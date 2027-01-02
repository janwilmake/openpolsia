// The notice mailer and terms versions (notices.ts, terms-versions.ts):
// the template (placeholders, blocks, markdown, values that can't add a
// link), who gets it (both brands, members, marketing opt-outs included;
// eval, trial, invalid and suppressed addresses not), the dry run (writes
// nothing), batches (confirm hash, brackets, per-call limit, one per user
// and notice, retries, the Resend payload), the stop on bounces and
// complaints through the real webhook handler, the breaker, and the terms
// records (consent, notified, the dashboard's OK, the report). D1 on Node's
// SQLite, Resend faked.
import { ORDERS_PER_DAY, ORDER_CENTS_PER_DAY } from "../src/mcp/confirm-in-chat";
import { orderBounds } from "../src/capabilities/hosting/app-open-pages";
import { CONFIRM_RISK } from "../src/platform/pages/account-pages";
import { ORDER_TERMS } from "../src/platform/order-terms";
import { SETUP_MEASURE_TERMS } from "../src/platform/measure-terms";
import { X_CHARGED, X_FROM_LABEL } from "../src/capabilities/social/x-price";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dryRun, firstName, handleNoticesAdmin, markdownToMail, noticeHash, moveProblem, noticeRecipients, renderNotice, saveNotice, sendNotice, stopReason, type Recipient } from "../src/platform/notices";
import { PHONE_AI_TERMS } from "../src/platform/phone-ai-terms";
import { AUTO_CONNECT_TERMS } from "../src/platform/auto-connect-terms";
import { SUBPROCESSORS } from "../src/platform/subprocessor-list";
import { PHONE_AI_AGREED } from "../src/capabilities/phone/phone-ai-page";
import { OPEN_CALL_TERMS, PREFILL_PLACEHOLDER, PREFILL_TERMS, SHARED_INBOX_TERMS, SOCIAL_LOOKUP_TERMS,
  acceptTerms,
  unacceptedTerms,
  legalPageAt,
  liveTermsHashes,
  pendingTerms,
  publishVersion,
  recordAccepted,
  recordNotified,
  renderLegalPage,
  SCHEDULED_VERSIONS,
  termsReport,
  versionInForce,
  versionPage
} from "../src/platform/terms-versions";
import { APP_MAIL_LIMITS, handleOutboundEvent } from "../src/capabilities/email/app-mail";
import { addressHash } from "../src/capabilities/email/outreach";
import { BRANDS, brandText } from "../src/platform/brand";
import { sha256Hex } from "../src/platform/encode";
import { BV, BV_ALL_FROM, LEAVE_BEFORE, bvSignsUp, day, entityTexts, partyOf, W } from "../src/platform/entity";
import { entityBlocks, fillMarkers, renderPricePage } from "../src/platform/pages/price-pages";
import { FREE_ALLOWANCE_USD } from "../src/platform/pricing";
import { feeFlatFrom, feeFlatFromProblem } from "../src/capabilities/payments/fee";
import { bracketMonths, monthName, switchName } from "../src/capabilities/payments/fee-tiers";
import { DOMAIN_SALES, renewalPriceCents } from "../src/capabilities/domains/domain-sales";
import { ADS, ADS_FEE_BPS, ADS_PAYOR, ADS_SELLER, AD_BALANCE } from "../src/capabilities/ads/ads-const";
import { WALLET } from "../src/capabilities/payments/wallet";
import { dashboardHTML, termsLine } from "../src/platform/pages/account-pages";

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
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT, brand TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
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
main.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES ('u5', ?)`).run(iso(NOW));

const SUBJECT = "{{brand}}: changes to our terms";
const BODY = `Hi {{first_name}},

{{#if firmkit}}You have {{companies}} companies on Firmkit.{{/if}}{{#unless firmkit}}You aren't on Firmkit.{{/unless}}

- Ads are sold by the BV.
- **From 1 February 2027** the BV runs {{brand}}.

The details: [the terms](https://{{site}}/terms) and [the prices](https://{{site}}/pricing).

Jan
{{brand}}`;

const rec = (over: Partial<Recipient> = {}): Recipient => ({ userId: "x", email: "x@example.com", name: "Ann", brand: BRANDS.firmkit, companies: 2, moves: true, ...over });

await test("the template: placeholders and blocks per variant, markdown as text and HTML, the brand's site", () => {
  const a = renderNotice({ subject: SUBJECT, body: BODY }, rec());
  assert.ok(!("error" in a));
  if ("error" in a) return;
  assert.equal(a.subject, "Firmkit: changes to our terms");
  assert.equal(a.variant, "firmkit");
  assert.match(a.text, /^Hi Ann,\n\nYou have 2 companies on Firmkit\.\n\n- Ads are sold/);
  assert.match(a.text, /- From 1 February 2027 the BV runs Firmkit\./, "bold markers gone from the text");
  assert.match(a.text, /The details: the terms \(https:\/\/firmkit\.ai\/terms\) and the prices \(https:\/\/firmkit\.ai\/pricing\)\./);
  assert.match(a.html, /<ul><li>Ads are sold by the BV\.<\/li><li><strong>From 1 February 2027<\/strong> the BV runs Firmkit\.<\/li><\/ul>/);
  assert.match(a.html, /<a href="https:\/\/firmkit\.ai\/terms">the terms<\/a> and <a href="https:\/\/firmkit\.ai\/pricing">the prices<\/a>/);
  assert.match(a.html, /<p>Jan<br>Firmkit<\/p>/);
  assert.deepEqual(a.unfilled, []);
  const bv = renderNotice({ subject: SUBJECT, body: BODY }, rec({ brand: BRANDS.openpolsia, moves: false }));
  assert.ok(!("error" in bv) && bv.variant === "openpolsia/bv");
  if (!("error" in bv)) {
    assert.match(bv.text, /^Hi Ann,\n\nYou aren't on Firmkit\.\n/);
    assert.match(bv.text, /openpolsia\.com\/terms/);
    assert.doesNotMatch(bv.text, /You have/);
  }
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

await test("template errors: an unknown placeholder or flag, a block that doesn't close, nesting; [brackets] are reported", async () => {
  const e1 = renderNotice({ subject: "x", body: "{{last_name}}" }, rec());
  assert.ok("error" in e1 && /unknown placeholder \{\{last_name\}\}/.test(e1.error));
  const e2 = renderNotice({ subject: "x", body: "{{#if rich}}a{{/if}}" }, rec());
  assert.ok("error" in e2 && /unknown flag "rich"/.test(e2.error));
  const e3 = renderNotice({ subject: "x", body: "{{#if moves}}a" }, rec());
  assert.ok("error" in e3 && /doesn't open or close/.test(e3.error));
  const e4 = renderNotice({ subject: "x", body: "{{#if moves}}{{#if firmkit}}a{{/if}}{{/if}}" }, rec());
  assert.ok("error" in e4);
  const b = renderNotice({ subject: "x", body: "From [move date] on, [a link](https://x.example) stays." }, rec());
  assert.ok(!("error" in b) && b.unfilled.join() === "[move date]");
  assert.equal(markdownToMail("a <script>\n\n- b & c").html.includes("<script>"), false);
  // The words are the link, the template's own only; saveNotice refuses an address that stays
  assert.equal(markdownToMail("Object? Reply. The full list: https://b.example/x").html, '<p>Object? Reply. <a href="https://b.example/x">The full list</a>.</p>');
  assert.match(renderNotice({ subject: "x", body: "{{first_name}} says: https://b.example" }, rec()) as any && (renderNotice({ subject: "x", body: "{{first_name}} says: https://b.example" }, rec()) as any).html, />https:\/\/b\.example<\/a>/, "never with a value in the words");
  for (const body of ["The new {{brand}} terms: https://{{site}}/terms", "See https://{{site}}/terms.", "Hi.\n\n{{#unless moves}}Pay at https://{{site}}/billing{{/unless}}"]) {
    const r = await saveNotice({ DB: env.DB, BV_FROM: env.BV_FROM } as any, { id: "shows-it", subject: "x", body }, "t");
    assert.ok("error" in r && /The words are the link/.test(r.error) && /\(https:\/\/openpolsia\.com\/(terms|billing)\)/.test(r.error), `${body}: ${JSON.stringify(r)}`);
  }
  assert.ok(!("error" in (await saveNotice({ DB: env.DB, BV_FROM: env.BV_FROM } as any, { id: "words-only", subject: "x", body: "The new terms: https://{{site}}/terms. [The {{brand}} prices](https://{{site}}/pricing)." }, "t"))));
  main.exec(`DELETE FROM notice WHERE id = 'words-only'`);
  assert.match(markdownToMail("[see https://a.example](https://b.example)").html, /<a href="https:\/\/b\.example">see https:\/\/a\.example<\/a>/, "no link inside a link");
});

// The approved notice (research/notice-mailer.md), as stored for terms-2027-02
const approvedDoc = readFileSync(join(ROOT, "research/notice-mailer.md"), "utf8");
const approvedSection = approvedDoc.slice(approvedDoc.indexOf("## The notice: terms-2027-02 (approved by Jan 8 Dec 2026"));
const APPROVED = { subject: approvedSection.match(/Subject: `([^`]+)`/)![1], body: approvedSection.match(/```\n([\s\S]*?)\n```/)![1] };

await test("the approved notice: the text word for word per variant; the move only for an account that moves; the brand's terms link; nothing unfilled", () => {
  assert.ok(approvedSection.length > 100, "the section is in the doc");
  const moves = renderNotice(APPROVED, rec());
  assert.ok(!("error" in moves), "error" in moves ? moves.error : "");
  if ("error" in moves) return;
  assert.equal(moves.subject, "Firmkit: your companies are now free");
  assert.equal(
    moves.text,
    `Hi Ann,

Your companies on Firmkit are now free, as many as you like.

Our fee on your sales is now 10% of each payment, at least €0.30, Stripe's fees included. Until the end of January no month costs more than the old fee.

From 21 December 2026, Wilmake B.V. runs Firmkit, instead of W (my sole proprietorship). My last email said 16 January 2027: it is sooner. Your account, companies and credit stay as they are.

From 21 December 2026:
- What your companies use (hosting, AI, calls, domains) is paid from your wallet at our cost + 10%. The first $2 a month is free. Credit you add stays valid for 12 months.
- Writing out a recorded call costs up to $0.0057 per recorded minute, however many people are in it. It was $0.0011 per person.
- Your AI can run ads for you: the network's price + 10%, and every campaign waits for your OK.

The new terms: https://firmkit.ai/terms/2027-02-01. Don't agree? Close your account before 16 January 2027 and we refund the credit you paid for and didn't use. Using Firmkit after that means you accept them.

The privacy page adds where you are in getting started (https://firmkit.ai/privacy/2027-02-01): the first time you reached each step and the step you are on, to show you the next one.

Questions? Just reply.

Jan
Firmkit

This email is about your contract, so it also goes to you if you turned off our reminders.
`
  );
  assert.deepEqual(moves.unfilled, []);
  assert.match(moves.html, /<p>From 21 December 2026:<\/p><ul><li>What your companies use/, "the lead-in, then a real list");
  assert.match(moves.html, /<p><a href="https:\/\/firmkit\.ai\/terms\/2027-02-01">The new terms<\/a>\. Don/, "the words are the link");
  const other = renderNotice(APPROVED, rec({ brand: BRANDS.openpolsia }));
  assert.ok(!("error" in other) && other.variant === "openpolsia");
  if (!("error" in other)) {
    assert.match(other.text, /The new terms: https:\/\/openpolsia\.com\/terms\/2027-02-01\./);
    assert.match(other.subject, /^OpenPolsia: /);
  }
  // An account made under the BV: the prices, not the move
  const bv = renderNotice(APPROVED, rec({ moves: false }));
  assert.ok(!("error" in bv) && bv.variant === "firmkit/bv");
  if (!("error" in bv)) {
    assert.match(bv.text, /as many as you like\.\n\nOur fee on your sales is now 10% of each payment, at least €0\.30, Stripe's fees included\. Until the end of January no month costs more than the old fee\.\n\nFrom 21 December 2026:\n/);
    assert.doesNotMatch(bv.text, /Wilmake|My last email|sole proprietorship/);
  }
  for (const out of [moves, other, bv]) if (!("error" in out)) assert.doesNotMatch(out.text + out.subject, /\{\{|\}\}|\[/);
});

// The move and the new sub-processors and controllers (research/notice-mailer.md), one email, 16 January 2027
const moveSection = approvedDoc.slice(approvedDoc.indexOf("## The notice: move-subprocessors-2027-01"));
const MOVE = { subject: moveSection.match(/Subject: `([^`]+)`/)![1], body: moveSection.match(/```\n([\s\S]*?)\n```/)![1] };

await test("the move and sub-processors notice: the code's date, the move only for accounts that move, the new sub-processors and controllers and the right to object for all, nothing unfilled", () => {
  assert.ok(moveSection.length > 100, "the section is in the doc");
  // (sent before Jan moved the date forward, 18 Dec 2026: it keeps its own, the day the refund right ends)
  const date = day(Date.parse(LEAVE_BEFORE));
  const moves = renderNotice(MOVE, rec());
  const bv = renderNotice(MOVE, rec({ moves: false, brand: BRANDS.openpolsia }));
  assert.ok(!("error" in moves) && !("error" in bv));
  if ("error" in moves || "error" in bv) return;
  assert.equal(moves.subject, `Firmkit: changes on ${date}`);
  assert.match(moves.text, new RegExp(`From ${date}, Wilmake B\\.V\\. runs Firmkit, instead of W`));
  assert.match(moves.text, /Close your account before 16 January 2027 and we refund the credit you paid for and didn't use\./);
  assert.doesNotMatch(bv.text, /Wilmake|sole proprietorship|Close your account/);
  for (const out of [moves, bv]) {
    for (const s of ["Microsoft", "Google", "Unipile", "TikTok", "WhatsApp"]) assert.ok(out.text.includes(`${s}`), s);
    assert.doesNotMatch(out.text, /Deepgram/, "Deepgram: Cloudflare-hosted on Workers AI, not a sub-processor");
    assert.match(out.text, /separate controllers, not as our sub-processors/);
    assert.match(out.text, /Reply before 16 January 2027/);
    assert.match(out.text, /\/security#subprocessors/);
    assert.deepEqual(out.unfilled, []);
    assert.doesNotMatch(out.text + out.subject, /\{\{|\}\}/);
  }
  assert.match(bv.text, /https:\/\/openpolsia\.com\/dpa/);
  assert.match(moves.html, /<ul><li><strong>Microsoft<\/strong>/, "a real list");
});

await test("the terms of 2027-02-01: readable now at /terms/2027-02-01 and /privacy/2027-02-01, served as /terms and /privacy from 21 Dec 2026; the text agrees with the notice and the code", async () => {
  const at = Date.parse("2026-12-21T00:00:00Z");
  assert.deepEqual(SCHEDULED_VERSIONS.map((v) => [v.id, v.effectiveAt]), [
    ["2027-02-01", "2026-12-21T00:00:00Z"],
    ["2027-02-01-b", "2026-12-22T12:00:00Z"],
    ["2027-02-01-c", "2026-12-23T12:00:00Z"],
    ["2027-02-01-d", ORDER_TERMS.effectiveAt],
    ["2027-02-01-f", SETUP_MEASURE_TERMS.effectiveAt],
    ["2027-02-01-h", PREFILL_TERMS.effectiveAt],
    ["2027-02-01-i", PHONE_AI_TERMS.effectiveAt],
    ["2027-02-01-j", AUTO_CONNECT_TERMS.effectiveAt],
    ["2027-02-01-k", OPEN_CALL_TERMS.effectiveAt],
    ["2027-02-01-l", SOCIAL_LOOKUP_TERMS.effectiveAt],
    ["2027-02-01-m", SHARED_INBOX_TERMS.effectiveAt],
    ["2027-02-01-e", X_CHARGED.from]
  ]);
  // One start for the prices, the terms, old domains' renewals and the move: they can't drift apart
  const started = JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8")).env.prod.vars.PRICING_V3_BILLING_FROM;
  assert.deepEqual([started, BV_ALL_FROM, DOMAIN_SALES.legacyUntil].map((t) => Date.parse(t)), [at, at, at]);
  const t = versionPage("/terms/2027-02-01");
  const p = versionPage("/privacy/2027-02-01");
  assert.ok(t && t.page === "terms" && p && p.page === "privacy");
  assert.equal(versionPage("/terms/2026-12-08"), null, "only versions written ahead");
  assert.equal(versionPage("/terms/2027-02-01/x"), null);
  assert.equal(versionPage("/terms"), null);
  assert.equal(legalPageAt("terms", at - 1), readFileSync(join(ROOT, "public/terms.html"), "utf8"), "the current page until the date");
  assert.equal(legalPageAt("terms", at), t!.html);
  assert.equal(legalPageAt("privacy", at), p!.html);
  assert.equal(legalPageAt("terms", Date.parse("2026-12-22T12:00:00Z") - 1), t!.html, "until 2027-02-01-b takes effect");
  assert.doesNotMatch(t!.html + p!.html, /\{\{|<!--\/?if:/, "the final text: no markers or blocks (nothing from env, e.g. STRIPE_TAX)");
  const anyEnv = { ...env, STRIPE_TAX: "1", FEE_FLAT_FROM: "2027-02-01T00:00:00Z", PRICING_V3_BILLING_FROM: "2027-02-01T00:00:00Z" };
  assert.equal(await renderLegalPage("terms", t!.html, anyEnv), t!.html, "renders as written, whatever the env");
  // The hash published now (the page as /terms/2027-02-01 renders it) is the live hash from the date
  const terms = await renderLegalPage("terms", t!.html, env);
  const privacy = await renderLegalPage("privacy", p!.html, env);
  const live = await liveTermsHashes(env, at);
  assert.equal(live.terms, await sha256Hex(terms));
  assert.equal(live.privacy, await sha256Hex(privacy));
  for (const page of [terms, privacy]) {
    assert.doesNotMatch(page, /\{\{|<!--\/?if:/, "every marker filled, no blocks left");
    assert.doesNotMatch(page, /made and run by W\b|W is the controller/);
    assert.match(page, new RegExp(`Wilmake B\\.V\\., a private limited company in the Netherlands\\s+\\(${ADS_SELLER.address.split(",")[0]}, 1015 BJ Amsterdam; KvK ${ADS_SELLER.kvk}\\)`));
    assert.match(page, /in force from 21 December 2026/);
    // Both brands, each in its own name: the intro keeps both names
    const firm = brandText(page, BRANDS.firmkit);
    assert.match(firm, /&#79;penPolsia and Firmkit are made and run by Wilmake B\.V\./);
    assert.doesNotMatch(firm, /Firmkit and Firmkit|openpolsia\.(com|app)\b/);
  }
  const flat = terms.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // The notice's promises, one by one
  assert.match(flat, /Companies are free, as many as you like\. What they use \(hosting, AI, email from apps, calls, phone numbers, domains\) is charged at our providers' prices plus 10%/);
  assert.match(flat, new RegExp(`gets US\\$${FREE_ALLOWANCE_USD} of usage free each month`), "the first $2 a month");
  assert.equal(FREE_ALLOWANCE_USD, 2, "the notice says $2");
  assert.match(flat, /Our fee is 10% of each payment a company takes, at least €0\.30 .* for payments made from 12 December 2026, 11:00 UTC\. We pay Stripe's own processing fees out of it/);
  // The fee's start and the last bracket month as the code counts them from production's FEE_FLAT_FROM
  const prod = JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8")).env.prod.vars;
  assert.equal(feeFlatFromProblem(prod), null);
  const flatFrom = await feeFlatFrom(prod);
  assert.ok(flat.includes(`for payments made from ${switchName(flatFrom)}.`) && flat.includes(`Before ${switchName(flatFrom)} our fee went by`), "the version names production's date");
  // The live terms switch at that minute, also when rendered ahead of it (a version published before its date)
  const live2 = readFileSync(join(ROOT, "public/terms.html"), "utf8");
  const e2 = { ...env, FEE_TIERS_FROM: prod.FEE_TIERS_FROM, FEE_FLAT_FROM: prod.FEE_FLAT_FROM, BV_FROM: "" };
  const [pre, post] = await Promise.all([flatFrom * 1000 - 1, flatFrom * 1000].map((t) => renderLegalPage("terms", live2, e2, t)));
  assert.match(pre, /Last updated: 20 December 2026<[\s\S]*20% of the first €100/);
  assert.match(post, /Last updated: 20 December 2026<[\s\S]*is 10% of each payment a company takes/);
  const b = bracketMonths(prod, flatFrom);
  assert.equal(b?.until, "2027-01");
  assert.match(flat, new RegExp(`up to the end of ${monthName(b!.until!)}, no calendar month costs more than these brackets`));
  assert.match(flat, /for the purchase and for every renewal, also of domains bought before 8 December 2026/);
  assert.equal(renewalPriceCents({ renewal_cost_cents: 1000, margin_bps: null }, at), 1100, "the code: + 10% from the date");
  assert.match(flat, new RegExp(`plus our fee of ${ADS_FEE_BPS / 100}%`));
  assert.match(flat, /Nothing runs until you approve it yourself, signed in, on the approval page/, "every campaign waits for your OK");
  assert.match(flat, new RegExp(`at most US\\$${AD_BALANCE.capPerFounderUsd.toLocaleString("en-US")} can be set aside at once across all your companies`));
  assert.match(flat, new RegExp(`Only credit you paid for pays for ads, from ${ADS.holdDays} days after you added it`));
  assert.match(flat, /"paid for by" Wilmake B\.V\./);
  assert.equal(ADS_PAYOR, "Wilmake B.V.");
  assert.match(flat, /A Company plan subscription becomes a monthly top-up of the same amount: from its next charge, what you pay is added to your wallet as credit\. You can lower, pause or stop it at any time/);
  assert.match(flat, /with W, a sole proprietorship in Groningen \(KvK 64843769\), until 20 December 2026\. Since 21 December 2026 they are with Wilmake B\.V\..*If you don't agree, close your account before 16 January 2027 and we refund the credit you paid for and didn't use\./);
  assert.match(APPROVED.body, new RegExp(`From ${day(Date.parse(BV_ALL_FROM))}, Wilmake B\\.V\\. runs`), "the notice names the code's date");
  assert.match(flat, /When you close your account, we refund unused credit you paid for/, "the notice: cancel and we refund your unused credit");
  // The notice: "Credit you add stays valid for 12 months" (wallet.ts expireCredits)
  assert.equal(WALLET.validMonths, 12);
  assert.equal(WALLET.validFrom, "2027-02-01T00:00:00.000Z", "older credit keeps the later start: nobody loses credit sooner");
  assert.match(flat, new RegExp(`Credit stays valid for ${WALLET.validMonths} months after it was added, and the oldest credit is used first; credit already in your wallet before 1 February 2027 counts as added on 1 February 2027`));
  assert.match(flat, /Credit we give you \(the free allowance, bonuses, the credit for an earlier subscription\) is never paid out/);
  assert.match(flat, /You can also choose a monthly top-up: a fixed amount added to your wallet from your card each month, which you can change or pause at any time/);
  assert.match(APPROVED.body, /The first \$2 a month is free\. Credit you add stays valid for 12 months\.\n/);
  assert.match(flat, /If you keep using the service after that, you accept the new terms/);
  assert.match(flat, /You sign in with Google, Microsoft or a link we email you\./, "sign-in (#387)");
  // One balance (Jan, 20 Dec 2026): ads are paid from the same credit, in every public text
  assert.match(flat, /Ads are paid from the same credit, per campaign you approve/);
  assert.match(flat, /What it doesn't use is ordinary wallet credit again/);
  for (const f of ["terms", "terms-2027-02-01", "privacy", "privacy-2027-02-01", "pricing", "docs", "security", "dpa"]) assert.doesNotMatch(readFileSync(join(ROOT, `public/${f}.html`), "utf8"), /ad\s+balance/i, f);
  // VAT is paid once, with the credit (Jan, 20 Dec 2026): the ads' terms and the skill promise no VAT or invoice of their own
  for (const f of ["public/terms-2027-02-01.html", "public/privacy-2027-02-01.html", "skills/run-ads/SKILL.md"]) assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8").replace(/\s+/g, " "), /VAT on ads is charged|VAT is invoiced|VAT included|invoices? for (ads|what ran)|plus VAT where it applies/i, f);
  assert.match(readFileSync(join(ROOT, "public/terms-2027-02-01.html"), "utf8"), /Where VAT applies, you pay it once, when you add credit/);
  // Where it comes on top (§10), and who pays none: never every EU business, a Dutch one does
  assert.match(readFileSync(join(ROOT, "public/terms-2027-02-01.html"), "utf8").replace(/\s+/g, " "), /Our prices exclude VAT\. .* business in another EU country than the Netherlands/);
  assert.match(flat, /If you are a consumer, you may go to the courts of the country where you live/);
  assert.match(flat, /report form/);
  assert.match(terms, /href="\/report"/);
  // The privacy page's additions
  const pflat = privacy.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const s of ["with how you signed in (Google, Microsoft or an emailed link)", "Microsoft : sign-in, if you choose it", "we delete them a week after they expire", "Twilio", "RealtimeKit", "Turnstile", "Notices about your contract", "Sanctions checks", "Identity check", "paid for by Wilmake B.V."]) assert.ok(pflat.includes(s), s);
});

await test("the terms of 2027-02-01-b: 2027-02-01 (locked) plus only Open Access's paragraphs; readable now, served as /terms and /privacy from its date; its hashes as the admin publishes them", async () => {
  const at = Date.parse("2026-12-22T12:00:00Z");
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const t = versionPage("/terms/2027-02-01-b")!;
  const p = versionPage("/privacy/2027-02-01-b")!;
  assert.ok(t.page === "terms" && p.page === "privacy");
  assert.equal(t.html, raw("terms-2027-02-01-b"));
  assert.equal(legalPageAt("terms", at - 1), raw("terms-2027-02-01"), "2027-02-01 until the date");
  assert.equal(legalPageAt("terms", at), t.html);
  assert.equal(legalPageAt("privacy", at), p.html);
  assert.equal(legalPageAt("privacy", Date.parse("2026-12-23T12:00:00Z") - 1), p.html, "until 2027-02-01-c takes effect");
  // Nothing else changed: without the added paragraphs, the line under the title and the link to its own privacy page, it is 2027-02-01 byte for byte
  const head = (id: string, eff: string, changed: string) => `<p class="updated">Version ${id}, in force from ${eff}. Last changed: ${changed}</p>`;
  const base = (h: string) => h.replace(head("2027-02-01-b", "22 December 2026", "24 December 2026"), head("2027-02-01", "21 December 2026", "20 December 2026")).replace('<a href="/privacy/2027-02-01-b">', '<a href="/privacy/2027-02-01">');
  const added = {
    terms: [/ {4}<p>\n {6}<strong>Your apps buying credit in other apps\.<\/strong>[\s\S]*?<\/p>\n/],
    privacy: [/ {4}<p>\n {6}<strong>Pay-per-call apps \(Open Access\)\.<\/strong>[\s\S]*?<\/p>\n/, / <strong>Agents' top-ups:<\/strong>[^<]*(?:<[^l][^<]*)*?(?=<\/li>)/, /A browser that gets a key for a pay-per-call app keeps it in a cookie on that app \(__Host-fk_key, one year\)\. /]
  };
  const strip = (h: string, rs: RegExp[]) => rs.reduce((x, r) => (assert.match(x, r), x.replace(r, "")), base(h));
  assert.equal(strip(t.html, added.terms), raw("terms-2027-02-01"));
  assert.equal(strip(p.html, added.privacy), raw("privacy-2027-02-01"));
  // What it adds (the live pages before the BV say the same)
  const flat = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // (one mandate per payer since 24 Dec 2026, agent-mandate.ts: "your" card and email, not the owner's; edited in place, better for users)
  for (const [f, who] of [["terms-2027-02-01-b", "your"], ["terms-2027-02-01-c", "your"], ["terms-2027-02-01-d", "your"], ["terms-2027-02-01-f", "your"], ["terms-2027-02-01-h", "your"], ["terms-2027-02-01-i", "your"], ["terms-2027-02-01-j", "your"], ["terms-2027-02-01-k", "your"], ["terms-2027-02-01-l", "your"], ["terms-2027-02-01-m", "your"], ["terms-2027-02-01-e", "your"], ["terms", "your"]]) assert.match(flat(raw(f)), new RegExp(`copied to that company's Stripe account \\(it sees the card's brand, last 4 digits, expiry and billing name\\) and charged there, and its Stripe receipt goes to ${who} email address`), f);
  for (const f of ["terms-2027-02-01-b", "terms-2027-02-01-c", "terms-2027-02-01-d", "terms-2027-02-01-f", "terms-2027-02-01-h", "terms-2027-02-01-i", "terms-2027-02-01-j", "terms-2027-02-01-k", "terms-2027-02-01-l", "terms-2027-02-01-m", "terms-2027-02-01-e", "terms"]) {
    assert.match(flat(raw(f)), /every company you pay for[^.]*\. These top-ups have their own most: they don't count toward your wallet's monthly spending limit\./, f);
    assert.match(flat(raw(f)), /nor an app of a company whose owner, an admin or payer is you or someone in the company that buys/, f);
    assert.doesNotMatch(flat(raw(f)), /When the owner of a company turns it on|a handover of the company turns it off/, f);
  }
  for (const [f, who] of [["privacy-2027-02-01-b", "your"], ["privacy-2027-02-01-c", "your"], ["privacy-2027-02-01-d", "your"], ["privacy-2027-02-01-f", "your"], ["privacy-2027-02-01-h", "your"], ["privacy-2027-02-01-i", "your"], ["privacy-2027-02-01-j", "your"], ["privacy-2027-02-01-k", "your"], ["privacy-2027-02-01-l", "your"], ["privacy-2027-02-01-m", "your"], ["privacy-2027-02-01-e", "your"], ["privacy", "your"]]) for (const want of [/SHA-256 of each key/, /each paid call for 90 days \(when, the method and path/, /daily totals of free and paid calls for 400 days/, /each top-up \(Stripe's payment id/, /a hash of the IP address that changes every day, deleted after 24 hours/, /__Host-fk_key, one year/, new RegExp(`${who} email address goes to Stripe as the receipt address`)]) assert.match(flat(raw(f)), want, `${f}: ${want}`);
  // The final text, rendered as written; the hashes the admin publishes are the files' own, and the live hashes from the date
  assert.doesNotMatch(t.html + p.html, /\{\{|<!--\/?if:/);
  const anyEnv = { ...env, STRIPE_TAX: "1", FEE_FLAT_FROM: "2027-02-01T00:00:00Z", PRICING_V3_BILLING_FROM: "2027-02-01T00:00:00Z" };
  assert.equal(await renderLegalPage("terms", t.html, anyEnv), t.html);
  assert.equal(await renderLegalPage("privacy", p.html, anyEnv), p.html);
  const live = await liveTermsHashes(env, at);
  assert.deepEqual(live, { terms: await sha256Hex(t.html), privacy: await sha256Hex(p.html) });
});

// ---------- W and the BV (entity.ts) ----------

await test("the BV's text: the terms say who runs the company, in the new sign-ups' text; before BV_FROM the old sentence stands; no \"Jan builds\" any more (gone 24 Dec 2026)", () => {
  const words = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  for (const bv of [false, true]) {
    const page = (f: string) => words(entityBlocks(raw(f), bv));
    assert.equal(page("terms").includes("Nobody at W runs your company for you."), !bv);
    assert.equal(page("terms").includes("You run your company yourself."), bv);
    assert.ok(page("privacy").includes("only to run the service, answer your support request"));
    assert.doesNotMatch(page("terms") + page("privacy"), /Jan builds|builds a first version|remove Jan/i);
    // (the DPA names it once: who confirms for the people who come in by auto-connect)
    for (const f of ["security", "dpa"]) assert.doesNotMatch(page(f).replace("the company's Claude organisation (auto-connect)", ""), /Claude/, f);
    assert.doesNotMatch(page("privacy"), /does the work with Claude|Claude Team/);
  }
  assert.doesNotMatch(words(raw("privacy-2027-02-01")), /does the work with Claude|Claude Team/);
  // End users' data in a logged call stays the company's: we are its processor
  assert.match(words(raw("dpa")), /End-user data in a logged call stays covered by this agreement\./);
  assert.match(words(raw("security")), /How you use the service: also to help you and to improve the product/);
  // What we do read with Claude: what a founder does with the service, as controller (Jan, 20 Dec 2026), never a company's contents
  for (const f of ["privacy", "privacy-2027-02-01"]) {
    const t = words(raw(f));
    for (const want of ["We do this with Claude, an AI made by Anthropic, so Anthropic receives it.", "We don't use Claude to read your company's mail, your customer lists, your documents or your apps' data; where a call in the log holds any of that, we leave it out.", "we then stop and delete our notes", "Apart from what section 2 says under", "Anthropic (Claude): what we look at to help you get going"]) assert.ok(t.includes(want), `${f}: ${want}`);
  }
  for (const f of ["terms-2027-02-01", "privacy-2027-02-01", "terms-2027-02-01-b", "privacy-2027-02-01-b", "terms-2027-02-01-c", "privacy-2027-02-01-c", "terms-2027-02-01-d", "privacy-2027-02-01-d", "terms-2027-02-01-f", "privacy-2027-02-01-f", "terms-2027-02-01-h", "privacy-2027-02-01-h", "terms-2027-02-01-i", "privacy-2027-02-01-i", "terms-2027-02-01-j", "privacy-2027-02-01-j", "terms-2027-02-01-k", "terms-2027-02-01-l", "terms-2027-02-01-m", "privacy-2027-02-01-k", "privacy-2027-02-01-l", "privacy-2027-02-01-m", "terms-2027-02-01-e", "privacy-2027-02-01-e"]) assert.doesNotMatch(words(raw(f)), /Jan builds|builds a first version|remove Jan|plan@/i, f);
});

const SIGNUPS = "2026-12-16T00:00:00Z";
await test("who an account is with: W before BV_FROM, the BV for accounts made from it, every account from 21 December 2026, to the second; without BV_FROM always W", () => {
  const E = { BV_FROM: SIGNUPS };
  const from = Date.parse(SIGNUPS);
  const all = Date.parse(BV_ALL_FROM);
  assert.equal(BV_ALL_FROM, "2026-12-21T00:00:00Z");
  const before = iso(from - 1);
  const after = iso(from);
  assert.deepEqual([from - 1, from, all - 1, all].map((t) => partyOf(E, before, t).name), [W.name, W.name, W.name, BV.name], "an account made before");
  assert.deepEqual([from, all - 1, all].map((t) => partyOf(E, after, t).name), [BV.name, BV.name, BV.name], "an account made from then on");
  assert.deepEqual([from - 1, from].map((t) => bvSignsUp(E, t)), [false, true]);
  for (const BV_FROM of [undefined, "", "soon"]) assert.equal(partyOf({ BV_FROM }, after, all + 1), W, "nothing signed, nothing moves");
});

await test("/terms, /privacy, /dpa and /security: W's text until BV_FROM; from then one text that is right for both groups on either side of 21 December, with the same two dates and parties; the next version agrees", async () => {
  const E = { ...env, BV_FROM: SIGNUPS };
  const from = Date.parse(SIGNUPS);
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const words = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const f of ["terms", "privacy", "dpa", "security"]) {
    // (who the one admin is: the director of Wilmake B.V., on both sides of BV_FROM; Jan, 15 Dec 2026)
    const old = words(entityBlocks(raw(f), bvSignsUp(E, from - 1))).replace(/the director of Wilmake B\.V\./g, "the director");
    assert.doesNotMatch(old, /Wilmake B\.V\.|\{\{BV|\{\{W_|16 December|16 January/, `${f}: nothing of the BV before BV_FROM`);
    const now = words(fillMarkers(entityBlocks(raw(f), bvSignsUp(E, from)), entityTexts(E)));
    // (all but the terms have a later change of their own: our own Claude, 20 Dec 2026; /dpa and
    // /security another: EU companies from 22 Dec 2026, and the platform database in the EU, 24 Dec
    // 2026, research/eu-region.md; /privacy and /dpa: who liked and reposted the founder's own X posts, 24 Dec 2026; /privacy: orders in other apps, 25 Dec 2026; /privacy: what measuring the setup plan keeps, 27 Dec 2026; /privacy: the texting form that opens filled in, 28 Dec 2026; /dpa and /security: AI on companies' phones, 28 Dec 2026; /dpa and /security: the EU and privacy changes, on the day of 2027-02-01-j)
    const released = new Date(AUTO_CONNECT_TERMS.effectiveAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    assert.ok(now.includes(`Last updated: ${{ terms: "16 December 2026", privacy: "28 December 2026", dpa: released, security: released }[f]}`), `${f} (node scripts/set-legal-date.mjs sets the day everywhere)`);
    assert.doesNotMatch(now, /\{\{BV|\{\{W_|if:(bv|w)-->/, f);
    if (f === "security") {
      // (the W and BV rows are in the one sub-processor table: price-pages.ts)
      const served = words(await renderPricePage("/security", raw(f), E, from));
      assert.match(served, /W \(KvK 64843769\) Only for accounts made on or after 16 December 2026, up to and including 20 December 2026: runs the systems for Wilmake B\.V\./);
      continue;
    }
    assert.match(now, /Account made on or after 16 December 2026: Wilmake B\.V\./, f);
    assert.match(now, new RegExp(`Account made before 16 December 2026: W, a sole proprietorship in Groningen, the Netherlands \\(KvK ${W.kvk}, VAT ${W.vat}\\), up to and including 20 December 2026`), f);
    assert.match(now, /21 December 2026/, f);
    if (f === "terms") assert.match(now, /close your account before 16 January 2027 and we refund/, "the notice's right to leave stays");
    for (const p of [W, BV]) assert.ok(now.includes(`${p.address}. KvK ${p.kvk}, VAT ${p.vat}.`), `${f}: ${p.name}'s contact`);
  }
  // As the site serves them, through the version code
  const at = async (page: "terms" | "privacy", t: number) => renderLegalPage(page, legalPageAt(page, t), E, t);
  assert.match(await at("terms", from - 1), /"We" means W;/);
  for (const t of [from, Date.parse(BV_ALL_FROM) - 1]) assert.match(await at("terms", t), /Your contract is with:/, iso(t));
  assert.match(await at("terms", Date.parse(BV_ALL_FROM)), /Version 2027-02-01, in force/);
  // Prices: the new sign-ups' terms charge today's until 21 December
  assert.match(words(await at("terms", from)), /On 21 December 2026 our prices and terms change to version 2027-02-01 \. If your account was made on or after 16 December 2026, you agree to that version now, from that date\./);
  assert.match(words(await at("terms", from)), /10\. Subscription/, "pricing v3's billing part isn't on");
});

await test("the new sign-ups' version, published ahead of its date, has the hash of the pages as served from that date; before it consent records the old one", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "migrations/0087_notices.sql"), "utf8"));
  const E = { ...env, DB: d1(db), BV_FROM: SIGNUPS };
  const from = Date.parse(SIGNUPS);
  for (const [id, effectiveAt] of [["2026-12-08", "2026-12-08T00:00:00Z"], ["2026-12-16", SIGNUPS]]) {
    const r = await publishVersion(E, { id, effectiveAt, url: "/terms" }, "test", from - 3600_000);
    assert.ok("version" in r);
    if ("version" in r && id === "2026-12-16") assert.equal(r.version.terms_hash, (await liveTermsHashes(E, from)).terms);
    if ("version" in r && id === "2026-12-08") assert.equal(r.version.terms_hash, (await liveTermsHashes(E, from - 1)).terms);
  }
  assert.equal(await recordAccepted(E.DB, "a", "consent", undefined, from - 1), "2026-12-08");
  assert.equal(await recordAccepted(E.DB, "b", "consent", undefined, from), "2026-12-16");
});

const hashOf = (a: string) => addressHash(env.OUTREACH_HASH_KEY, a);
main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at, expires_at) VALUES (?, 'bounced', ?, NULL)`).run((await hashOf("gone@example.com"))!, iso(NOW));

await test("recipients: every account of both brands, marketing opt-outs and members too; not eval, trial, invalid or suppressed addresses", async () => {
  const { recipients, suppressed, excluded } = await noticeRecipients(env);
  assert.deepEqual(recipients.map((r) => r.userId), ["u1", "u2", "u3", "u4", "u5", "u6"], "oldest first");
  assert.deepEqual(suppressed.map((r) => r.userId), ["u7"]);
  assert.deepEqual(excluded, { invalid: 1, suppressed: 1 }, "the trial is never counted; 'not an address' is invalid");
  const by = Object.fromEntries(recipients.map((r) => [r.userId, r]));
  assert.equal(by.u1.companies, 2);
  assert.equal(by.u2.companies, 0, "eval companies not counted");
  assert.equal(by.u2.brand.id, "openpolsia", "no brand: OpenPolsia");
  assert.equal(by.u3.brand.id, "firmkit");
});

// Terms versions
await test("terms versions: published with given texts (hash), again in place until a notice is claimed or someone is notified or accepted, then locked; a bad id or date refused; in force by date", async () => {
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
  const again = await publishVersion(env, { id: "2026-12-01", effectiveAt: "2026-12-01T00:00:00Z", texts: { terms: "old terms, fixed", privacy: "old privacy" } }, "test", NOW);
  assert.ok("version" in again && again.version.terms_hash !== a.version.terms_hash && again.version.privacy_hash === a.version.privacy_hash, "nothing sent yet: in place, a new hash");
  // Locked by a notice email claimed for it (a skipped row sent nothing), or a user notified or accepted
  const v = { id: "2026-11-01", effectiveAt: "2026-11-01T00:00:00Z", texts: { terms: "t", privacy: "p" } };
  assert.ok("version" in (await publishVersion(env, v, "test", NOW)));
  main.prepare(`INSERT INTO notice (id, subject, body, terms_version, created_at, updated_at) VALUES ('lock', 's', 'b', '2026-11-01', ?, ?)`).run(iso(NOW), iso(NOW));
  const send = main.prepare(`INSERT INTO notice_send (notice_id, user_id, email, brand, variant, status, at, updated_at) VALUES ('lock', 'u9', 'x@example.com', 'firmkit', 'firmkit/free', ?, ?, ?)`);
  send.run("skipped", iso(NOW), iso(NOW));
  assert.ok("version" in (await publishVersion(env, v, "test", NOW)), "a skipped row doesn't lock");
  main.prepare(`UPDATE notice_send SET status = 'claimed' WHERE notice_id = 'lock'`).run();
  const claimed = await publishVersion(env, v, "test", NOW);
  assert.ok("error" in claimed && claimed.status === 409, "a claimed send locks it");
  main.prepare(`DELETE FROM notice_send WHERE notice_id = 'lock'`).run();
  main.prepare(`DELETE FROM notice WHERE id = 'lock'`).run();
  for (const status of ["notified", "accepted"]) {
    main.prepare(`INSERT INTO user_terms (user_id, version_id, status, how, at) VALUES ('u9', '2026-11-01', ?, 'notice', ?)`).run(status, iso(NOW));
    const locked = await publishVersion(env, v, "test", NOW);
    assert.ok("error" in locked && locked.status === 409, status);
    main.prepare(`DELETE FROM user_terms WHERE version_id = '2026-11-01'`).run();
  }
  main.prepare(`DELETE FROM terms_version WHERE id = '2026-11-01'`).run();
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
  const bad = await saveNotice(env, { id: "Terms!", subject: SUBJECT, body: BODY }, "test", NOW);
  assert.ok("error" in bad);
  const noVersion = await saveNotice(env, { id: "terms-2027-02", subject: SUBJECT, body: BODY, termsVersion: "2027-03-01" }, "test", NOW);
  assert.ok("error" in noVersion && /isn't published/.test(noVersion.error));
  const twoLines = await saveNotice(env, { id: "terms-2027-02", subject: "a\nb", body: BODY }, "test", NOW);
  assert.ok("error" in twoLines);
  const s = await saveNotice(env, { id: "terms-2027-02", subject: SUBJECT, body: BODY, termsVersion: "2027-02-01" }, "test", NOW);
  assert.ok(!("error" in s));
  if ("error" in s) return;
  hash = s.hash;
  assert.equal(s.notice.reply_to, "jan@firmkit.ai");
  const before = count(`SELECT COUNT(*) AS n FROM notice_send`);
  const d: any = await dryRun(env, s.notice, { list: true });
  assert.equal(d.hash, hash);
  assert.equal(d.recipients, 6);
  assert.deepEqual(d.perBrand, { firmkit: 3, openpolsia: 3 });
  assert.deepEqual(d.perVariant, { firmkit: 3, openpolsia: 3 });
  assert.deepEqual(Object.keys(d.samples).sort(), ["firmkit", "openpolsia"]);
  assert.equal(d.samples.firmkit.forUser, "u1");
  assert.match(d.samples.firmkit.text, /^Hi Ann,/);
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

await test("send: refused without the dry run's hash, after its terms version was published again, with brackets left, or while the breaker is tripped", async () => {
  const r1 = await sendNotice(env, "terms-2027-02", { confirm: "nope" });
  assert.equal(r1.status, 409);
  // The terms version published again in place after the dry run: the old hash is refused, a new dry run gives a new one
  const version = { id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00Z", url: "/terms", note: "ads, the BV, prices" };
  assert.ok("version" in (await publishVersion(env, { ...version, texts: { terms: "new terms, edited", privacy: "new privacy" } }, "test", NOW)));
  const stale = await sendNotice(env, "terms-2027-02", { confirm: hash });
  assert.equal(stale.status, 409);
  assert.match(String(stale.body.error), /terms version changed/);
  const fresh: any = await dryRun(env, (await DB.prepare(`SELECT * FROM notice WHERE id = 'terms-2027-02'`).first<any>())!);
  assert.notEqual(fresh.hash, hash);
  assert.equal(stale.body.hash, fresh.hash);
  assert.equal(resend.length, 0);
  // Back to the text the dry run saw: its hash holds again
  assert.ok("version" in (await publishVersion(env, { ...version, texts: { terms: "new terms", privacy: "new privacy" } }, "test", NOW)));
  assert.equal(((await dryRun(env, (await DB.prepare(`SELECT * FROM notice WHERE id = 'terms-2027-02'`).first<any>())!)) as any).hash, hash);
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
  await saveNotice(env, { id: "brackets", subject: "x", body: "On [move date]." }, "test", NOW);
  const bh = await noticeHash(env, (await DB.prepare(`SELECT * FROM notice WHERE id = 'brackets'`).first<any>())!);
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
  assert.equal(first.body.from, "Firmkit <noreply@firmkit.ai>");
  assert.deepEqual(first.body.to, ["ann@example.com"]);
  assert.equal(first.body.reply_to, "jan@firmkit.ai");
  assert.deepEqual(first.body.tags, [{ name: "op_kind", value: "notice" }, { name: "op_notice", value: "terms-2027-02" }]);
  assert.equal(first.body.headers, undefined, "no List-Unsubscribe: a contractual notice");
  assert.match(first.body.text, /^Hi Ann,\n\nYou have 2 companies on Firmkit\.\n\n- Ads are sold/);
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
  const change = await saveNotice(env, { id: "terms-2027-02", subject: "other", body: BODY }, "test", NOW);
  assert.ok("error" in change && change.status === 409);
});

await test("a new account later: the next run sends to it only", async () => {
  user("u8", "late@example.com", "Late", "firmkit", NOW);
  const r = await sendNotice(env, "terms-2027-02", { confirm: hash }, () => NOW + 3600_000);
  assert.equal(r.body.sent, 1);
  assert.equal(resend.at(-1)!.body.to[0], "late@example.com");
});

await test("failures: a 5xx is tried again within a day with the same key, a 4xx always, at most 3 tries; a claim older than 23 hours never by itself", async () => {
  await saveNotice(env, { id: "retry-test", subject: "x {{brand}}", body: "Hi {{first_name}}" }, "test", NOW);
  const h = await noticeHash(env, (await DB.prepare(`SELECT * FROM notice WHERE id = 'retry-test'`).first<any>())!);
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
  await saveNotice(env, { id: "rate-test", subject: "x", body: "y" }, "test", NOW);
  const rh = await noticeHash(env, (await DB.prepare(`SELECT * FROM notice WHERE id = 'rate-test'`).first<any>())!);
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
  await saveNotice(env, { id: "spike", subject: "x", body: "Hi" }, "test", NOW);
  const h = await noticeHash(env, (await DB.prepare(`SELECT * FROM notice WHERE id = 'spike'`).first<any>())!);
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
  await publishVersion(env, { id: "2026-11-01", effectiveAt: "2026-11-01T00:00:00Z", texts: { terms: "t0", privacy: "p0" } }, "test", NOW);
  const no = await acceptTerms(DB, "u4", { version: "2026-11-01" }, NOW);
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
  assert.equal(rep.live, undefined, "the live pages aren't hash-checked (small edits need no version)");
  const locked = await publishVersion(env, { id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00Z", texts: { terms: "changed", privacy: "changed" } }, "test", NOW);
  assert.ok("error" in locked && locked.status === 409, "notified: locked");
  assert.equal(v.accepted, 2);
  assert.equal(v.notified, 5);
  assert.equal(v.usedAfter, 1, "u1 used it after the date; u5 only before");
  const before: any = await termsReport(env, NOW);
  assert.equal(before.versions.find((x: any) => x.id === "2027-02-01").usedAfter, null, "not in effect yet");
});

await test("the dashboard's line for who never accepted any: the version in force, until OK or a sign-in; being notified, or OK to a later version, isn't accepting; who accepted an older one isn't asked", async () => {
  main.prepare(`DELETE FROM user_terms WHERE user_id LIKE 'n%'`).run();
  assert.equal(await unacceptedTerms(DB, "n1", NOW), "2026-12-01", "nothing recorded");
  assert.equal(await unacceptedTerms(DB, "n1", Date.parse("2026-12-10")), "2026-12-01");
  assert.equal(await unacceptedTerms(DB, "n1", Date.parse("2020-01-01")), null, "nothing in force then");
  for (const v of ["2026-12-01", "2027-02-01"]) await recordNotified(DB, "n1", v, "n", NOW);
  assert.equal(await unacceptedTerms(DB, "n1", NOW), "2026-12-01", "told isn't accepted");
  assert.ok("ok" in (await acceptTerms(DB, "n1", { version: "2027-02-01" }, NOW)));
  assert.equal(await unacceptedTerms(DB, "n1", NOW), "2026-12-01", "only the later version accepted: not the one in force");
  assert.ok("ok" in (await acceptTerms(DB, "n1", { version: "2026-12-01" }, NOW)));
  assert.equal(await unacceptedTerms(DB, "n1", NOW), null);
  // Never told, never asked: OK to the one in force; then nothing more to say yes to
  assert.ok("ok" in (await acceptTerms(DB, "n2", { version: "2026-12-01" }, NOW)));
  // An older version accepted: §16 and the notices carry them, no line
  await recordAccepted(DB, "n3", "sign-in", "2026-11-01", NOW);
  assert.equal(await unacceptedTerms(DB, "n3", NOW), null);
  // Signing in after the move of 16 January and after 1 February: the version in force then
  assert.equal(await recordAccepted(DB, "n4", "sign-in", undefined, Date.parse("2027-01-17")), "2026-12-01");
  assert.equal(await recordAccepted(DB, "n4", "sign-in", undefined, Date.parse("2027-02-02")), "2027-02-01");
  const line = termsLine({ id: "2026-12-01", agree: true });
  assert.match(line, /^<p class="terms" id="terms"><span>With OK you accept our <a href="\/terms"[^>]*>Terms<\/a> and confirm you're 18\+\. · <a href="\/privacy"[^>]*>Privacy policy<\/a><\/span> <button[^>]*data-version="2026-12-01"[^>]*>OK<\/button><\/p>$/);
});

await test("the dashboard's line: date, Read and OK; the version and link escaped; only a path or https link", () => {
  const line = termsLine({ id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00.000Z", url: "/terms" });
  assert.match(line, /New terms from 1 Feb 2027\. <a href="\/terms"[^>]*>Read<\/a> <button[^>]*data-version="2027-02-01"[^>]*>OK<\/button>/);
  assert.match(termsLine({ id: "x", effectiveAt: "2027-02-01", url: "javascript:alert(1)" }), /href="\/terms"/);
  assert.match(termsLine({ id: "x", effectiveAt: "2027-02-01", url: "//evil.example" }), /href="\/terms"/);
  const page = dashboardHTML({ email: "ann@example.com", companies: [], terms: { id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00.000Z", url: null } });
  assert.match(page, /id="terms"/);
  assert.match(page, /function acceptTerms/);
  assert.doesNotMatch(dashboardHTML({ email: "ann@example.com", companies: [] }), /id="terms"/);
});

await test("the move's line: not sent while BV_FROM is unset, nor with less than 30 days to go to an account that moves and was never told; accounts made under the BV get the notice without it", async () => {
  main.prepare(`DELETE FROM app_mail_breaker`).run();
  const E = { ...env, BV_FROM: SIGNUPS };
  const saved = await saveNotice(env, { id: "move-test", subject: APPROVED.subject, body: APPROVED.body }, "test", NOW);
  assert.ok(!("error" in saved), JSON.stringify(saved));
  const hash = String((await sendNotice(E, "move-test", { confirm: "?" }, () => NOW)).body.hash);
  const unset = await sendNotice(env, "move-test", { confirm: (await sendNotice(env, "move-test", { confirm: "?" }, () => NOW)).body.hash }, () => NOW);
  assert.equal(unset.status, 409);
  assert.match(String(unset.body.error), /BV_FROM isn't set/);
  const early = await sendNotice(E, "move-test", { confirm: hash }, () => Date.parse(SIGNUPS) - 1);
  assert.equal(early.status, 409);
  assert.match(String(early.body.error), /Wait until BV_FROM/);
  const late = await sendNotice(E, "move-test", { confirm: hash }, () => Date.parse("2026-12-17T00:00:01Z"));
  assert.equal(late.status, 409);
  assert.match(String(late.body.error), /Only 3 days/);
  // The notice of 16 December told them all: a second one with the sooner day goes out
  main.prepare(`INSERT INTO notice (id, subject, body, status, created_at, updated_at) VALUES ('move-subprocessors-2027-01', 'x', 'x', 'sending', ?, ?)`).run(iso(NOW), iso(NOW));
  assert.equal((await sendNotice(E, "move-test", { confirm: hash }, () => Date.parse("2026-12-17T00:00:01Z"))).status, 409, "not all of them yet");
  main.prepare(`UPDATE notice SET status = 'done' WHERE id = 'move-subprocessors-2027-01'`).run();
  resend = [];
  const ok = await sendNotice(E, "move-test", { confirm: hash, limit: 50 }, () => Date.parse("2026-12-16T23:00:00Z"));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const byTo = Object.fromEntries(resend.map((s) => [String(s.body.to), s.body.text as string]));
  assert.match(byTo["ann@example.com"], /From 21 December 2026, Wilmake B\.V\. runs/);
  assert.ok(byTo["late@example.com"], "made on 20 December, after BV_FROM");
  assert.doesNotMatch(byTo["late@example.com"], /Wilmake/);
  // Later accounts still get it: only the ones that move needed the 30 days
  user("u9new", "new@example.com", "New", null, NOW + 3600_000);
  resend = [];
  const after = await sendNotice(E, "move-test", { confirm: hash }, () => NOW + 7200_000);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(resend.length, 1);
  assert.doesNotMatch(resend[0].body.text, /Wilmake/);
  const report = await termsReport(E, NOW);
  const n = report.accounts as { w: number; bv: number };
  const made = count(`SELECT COUNT(*) AS n FROM "user" WHERE "createdAt" >= ?`, iso(Date.parse(SIGNUPS)));
  assert.ok(made >= 2);
  assert.deepEqual([n.bv, n.w + n.bv], [made, count(`SELECT COUNT(*) AS n FROM "user"`)]);
});

await test("the move's dates are in the confirmed hash: BV_FROM changed after the dry run refuses the send", async () => {
  const E = { ...env, BV_FROM: SIGNUPS };
  const MONDAY = Date.parse("2026-12-16T09:00:00Z");
  const s = await saveNotice(E, { id: "move-date", subject: APPROVED.subject, body: APPROVED.body }, "test", NOW);
  assert.ok(!("error" in s));
  const d: any = await dryRun(E, (s as any).notice);
  resend = [];
  // 2025: every account would count as the BV's own and get the notice without the line
  const r = await sendNotice({ ...env, BV_FROM: "2025-12-20T00:00:00Z" }, "move-date", { confirm: d.hash }, () => MONDAY);
  assert.equal(r.status, 409);
  assert.match(String(r.body.error), /a date of the move/);
  assert.equal(resend.length, 0);
  const same = await sendNotice(E, "move-date", { confirm: d.hash, limit: 1 }, () => MONDAY);
  assert.equal(same.status, 200, `unchanged, the same hash holds: ${JSON.stringify(same.body)}`);
});

await test("a text that names the BV without the moves block or the code's date is refused: at saving, in the dry run and at the send", async () => {
  const plain = APPROVED.body.replace("{{#if moves}}\n", "").replace("{{/if}}\nFrom 21 December", "From 21 December");
  assert.ok(plain !== APPROVED.body && plain.includes("Wilmake B.V. runs") && !plain.includes("{{#if moves}}"));
  const otherDate = APPROVED.body.replace("From 21 December 2026, Wilmake", "From 1 March 2027, Wilmake");
  assert.equal(moveProblem(APPROVED, NOW), null);
  for (const [id, body, why] of [["plain", plain, /only inside \{\{#if moves\}\}/], ["other-date", otherDate, /must name the date accounts move: 21 December 2026/]] as const) {
    const s = await saveNotice(env, { id, subject: "x", body }, "test", NOW);
    assert.ok("error" in s && why.test(s.error), id);
    // Stored by an older version of this code: refused there too, also with BV_FROM empty
    main.prepare(`INSERT INTO notice (id, subject, body, created_at, updated_at) VALUES (?, 'x', ?, ?, ?)`).run(id, body, iso(NOW), iso(NOW));
    const row = (await DB.prepare(`SELECT * FROM notice WHERE id = ?`).bind(id).first<any>())!;
    const d: any = await dryRun(env, row);
    resend = [];
    const r = await sendNotice(env, id, { confirm: d.hash }, () => NOW);
    assert.equal(r.status, 400, id);
    assert.match(String(r.body.error), why);
    assert.equal(resend.length, 0);
  }
  assert.match(String(moveProblem({ subject: "Wilmake BV takes over", body: "x" }, NOW)), /only inside/, "the subject too");
  assert.equal(moveProblem({ subject: "x", body: "An invoice from Wilmake B.V." }, Date.parse(BV_ALL_FROM)), null, "after the move it is just our name");
});

await test("three promises of the move: what you buy is sold by the BV, cancelling gives unused credit back, and who holds the data on payments", () => {
  const E = { BV_FROM: SIGNUPS };
  const page = (f: string) => fillMarkers(entityBlocks(readFileSync(join(ROOT, `public/${f}.html`), "utf8"), true), entityTexts(E)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(page("terms"), /What you buy from us from 16 December 2026 \(wallet credit, domains, ads\) is sold by Wilmake B\.V\. in both cases/);
  assert.match(page("terms"), /if you don't agree, close your account before 16 January 2027 and we refund/i);
  assert.match(page("privacy"), /Your payments to us from 16 December 2026, and our ads service: Wilmake B\.V\./);
  // Consumers: 14 days for wallet credit, in both versions
  for (const f of ["terms", "terms-2027-02-01"]) assert.match(page(f), /withdraw from adding credit within 14 days of paying it/, f);
});

await test("the terms of 2027-02-01-c: 2027-02-01-b (published, locked from its date) plus only Verified revenue's privacy item; readable now, served as /terms and /privacy from its date; its hashes as the admin publishes them", async () => {
  const at = Date.parse("2026-12-23T12:00:00Z");
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const t = versionPage("/terms/2027-02-01-c")!;
  const p = versionPage("/privacy/2027-02-01-c")!;
  assert.ok(t.page === "terms" && p.page === "privacy");
  assert.equal(t.html, raw("terms-2027-02-01-c"));
  assert.equal(p.html, raw("privacy-2027-02-01-c"));
  assert.equal(legalPageAt("terms", at - 1), raw("terms-2027-02-01-b"), "2027-02-01-b until the date");
  assert.equal(legalPageAt("terms", at), t.html);
  assert.equal(legalPageAt("privacy", at), p.html);
  // Nothing else changed: without the added item, the line under the title and the link to its own privacy page, it is 2027-02-01-b byte for byte
  const head = (id: string, eff: string, changed: string) => `<p class="updated">Version ${id}, in force from ${eff}. Last changed: ${changed}</p>`;
  const base = (h: string) => h.replace(head("2027-02-01-c", "23 December 2026", "24 December 2026"), head("2027-02-01-b", "22 December 2026", "24 December 2026")).replace('<a href="/privacy/2027-02-01-c">', '<a href="/privacy/2027-02-01-b">');
  assert.equal(base(t.html), raw("terms-2027-02-01-b"));
  const item = / {6}<li><strong>Public revenue\.<\/strong>[^\n]*<\/li>\n/;
  assert.match(p.html, item);
  assert.equal(base(p.html).replace(item, ""), raw("privacy-2027-02-01-b"));
  // The item is the live page's, word for word
  assert.equal(p.html.match(item)![0], raw("privacy").match(item)![0]);
  const flat = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const want of [/single payments or customers are made hard to work out/, /MRR once a month/, /Someone who buys in the same month can still narrow down what others paid/]) assert.match(flat(p.html), want);
  // The final text, rendered as written; the hashes the admin publishes are the files' own, and the live hashes from the date
  assert.doesNotMatch(t.html + p.html, /\{\{|<!--\/?if:/);
  const anyEnv = { ...env, STRIPE_TAX: "1", FEE_FLAT_FROM: "2027-02-01T00:00:00Z", PRICING_V3_BILLING_FROM: "2027-02-01T00:00:00Z" };
  assert.equal(await renderLegalPage("terms", t.html, anyEnv), t.html);
  assert.equal(await renderLegalPage("privacy", p.html, anyEnv), p.html);
  const live = await liveTermsHashes(env, at);
  assert.deepEqual(live, { terms: await sha256Hex(t.html), privacy: await sha256Hex(p.html) });
});

await test("the terms of 2027-02-01-e: 2027-02-01-m plus only the use of X, paid; in force when the charging starts, and named with that date in the notice", async () => {
  const at = Date.parse(X_CHARGED.from);
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  assert.equal(legalPageAt("terms", at - 1), raw("terms-2027-02-01-m"));
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-e"), raw("privacy-2027-02-01-e")]);
  const day = new Date(Date.parse(SCHEDULED_VERSIONS.find((v) => v.id === "2027-02-01-m")!.effectiveAt)).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const back = (h: string) => h.replace(`Version 2027-02-01-e, in force from ${X_FROM_LABEL}. Last changed: 2 January 2027`, `Version 2027-02-01-m, in force from ${day}. Last changed: 2 January 2027`).replace('<a href="/privacy/2027-02-01-e">', '<a href="/privacy/2027-02-01-m">');
  assert.equal(back(raw("privacy-2027-02-01-e")), raw("privacy-2027-02-01-m"));
  assert.equal(back(raw("terms-2027-02-01-e")).replace("posting and reading on X, ", "").replace(/ X is paid from that credit from the first post or read[\s\S]*?a month per company\./, ""), raw("terms-2027-02-01-m"));
  const doc = readFileSync(join(ROOT, "research/notice-mailer.md"), "utf8");
  const notice = doc.slice(doc.indexOf("## The notice: x-2027-02"));
  assert.ok(notice.includes(`From ${X_FROM_LABEL} it comes from your wallet`) && notice.includes("/terms/2027-02-01-e"));
});

await test("the terms of 2027-02-01-m: 2027-02-01-l (in force) plus only who reads the messages of a person's own account in a company's inbox, the same in -e; its date the same in the files", async () => {
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const at = Date.parse(SHARED_INBOX_TERMS.effectiveAt);
  const before = Date.parse(SOCIAL_LOOKUP_TERMS.effectiveAt);
  assert.ok(before < at && at < Date.parse(X_CHARGED.from), "between -l and -e");
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-m"), raw("privacy-2027-02-01-m")]);
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-l"), raw("privacy-2027-02-01-l")]);
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const back = (h: string) => h.replace(`Version 2027-02-01-m, in force from ${day(at)}. Last changed: 2 January 2027`, `Version 2027-02-01-l, in force from ${day(before)}. Last changed: 1 January 2027`).replace('<a href="/privacy/2027-02-01-m">', '<a href="/privacy/2027-02-01-l">');
  assert.equal(back(raw("terms-2027-02-01-m")), raw("terms-2027-02-01-l"));
  const added = / {4}<p>\n {6}The comments and messages that come to an X, Bluesky or Mastodon account[\s\S]*?<\/p>\n/;
  const said = raw("privacy-2027-02-01-m").match(added)?.[0];
  assert.ok(said);
  assert.equal(back(raw("privacy-2027-02-01-m")).replace(added, ""), raw("privacy-2027-02-01-l"));
  for (const f of ["privacy-2027-02-01-e", "privacy"]) assert.equal(raw(f).match(added)?.[0], said, f);
});

await test("the terms of 2027-02-01-l: 2027-02-01-k (in force) plus only ScrapeCreators, who reads founders' public business pages for us, and no card to take over a company, the same in every later page; its date the same in the files", async () => {
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const at = Date.parse(SOCIAL_LOOKUP_TERMS.effectiveAt);
  assert.ok(Date.parse(OPEN_CALL_TERMS.effectiveAt) < at && at < Date.parse(X_CHARGED.from), "between -k and -e");
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-l"), raw("privacy-2027-02-01-l")]);
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-k"), raw("privacy-2027-02-01-k")]);
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const back = (h: string) => h.replace(`Version 2027-02-01-l, in force from ${day(at)}. Last changed: 1 January 2027`, `Version 2027-02-01-k, in force from ${day(Date.parse(OPEN_CALL_TERMS.effectiveAt))}. Last changed: 30 December 2026`).replace('<a href="/privacy/2027-02-01-l">', '<a href="/privacy/2027-02-01-k">');
  // "Who pays": who takes over a company needs no card to accept, here and in -e
  const [was, now] = [/After a handover the new owner pays; if the company uses paid things, they add a card when they\s+accept, and until then you keep paying\./, /After a handover the new owner pays\. They need no card to accept; what needs a card pauses until\s+they add one\./];
  assert.match(raw("terms-2027-02-01-e"), now);
  assert.equal(back(raw("terms-2027-02-01-l")).replace(now, raw("terms-2027-02-01-k").match(was)![0]), raw("terms-2027-02-01-k"));
  const added = [/ For a business page on Instagram or Facebook we may use ScrapeCreators,[^\n]*?phone number\.(?=<\/li>)/, / {6}<li><strong>ScrapeCreators<\/strong>[^\n]*<\/li>\n/];
  assert.equal(added.reduce((h, a) => h.replace(a, ""), back(raw("privacy-2027-02-01-l"))), raw("privacy-2027-02-01-k"));
  for (const a of added) {
    const said = raw("privacy-2027-02-01-l").match(a)?.[0];
    assert.ok(said);
    for (const f of ["privacy-2027-02-01-e", "privacy"]) assert.equal(raw(f).match(a)?.[0], said, f);
  }
});

await test("the terms of 2027-02-01-k: 2027-02-01-j (published) plus only what we keep of who RSVPs for the open call, the same in every later page; its date the same in the files", async () => {
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const at = Date.parse(OPEN_CALL_TERMS.effectiveAt);
  assert.ok(Date.parse(AUTO_CONNECT_TERMS.effectiveAt) < at && at < Date.parse(X_CHARGED.from), "between -j and -e");
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-k"), raw("privacy-2027-02-01-k")]);
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-j"), raw("privacy-2027-02-01-j")]);
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const back = (h: string) => h.replace(`Version 2027-02-01-k, in force from ${day(at)}. Last changed: 30 December 2026`, `Version 2027-02-01-j, in force from ${day(Date.parse(AUTO_CONNECT_TERMS.effectiveAt))}. Last changed: 30 December 2026`).replace('<a href="/privacy/2027-02-01-k">', '<a href="/privacy/2027-02-01-j">');
  assert.equal(back(raw("terms-2027-02-01-k")), raw("terms-2027-02-01-j"));
  const item = /\n {6}<li id="open-call">[^\n]*<\/li>/;
  const said = raw("privacy-2027-02-01-k").match(item)?.[0];
  assert.ok(said);
  assert.equal(back(raw("privacy-2027-02-01-k")).replace(item, ""), raw("privacy-2027-02-01-j"));
  for (const f of ["privacy-2027-02-01-l", "privacy-2027-02-01-m", "privacy-2027-02-01-e", "privacy"]) assert.equal(raw(f).match(item)?.[0], said, f);
  // The app's email log (app-mail.ts) forgets an address after the days the page says
  assert.ok(said.includes(`whether it arrived) is kept ${APP_MAIL_LIMITS.logDays} days.`));
});

await test("the terms of 2027-02-01-j: 2027-02-01-i (locked: in force and accepted) plus only joining through Claude and who left a team; its day the same in the files", async () => {
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const at = Date.parse(AUTO_CONNECT_TERMS.effectiveAt);
  assert.ok(Date.parse(PHONE_AI_TERMS.effectiveAt) < at && at < Date.parse(X_CHARGED.from), "between -i and -e");
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-i"), raw("privacy-2027-02-01-i")]);
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-j"), raw("privacy-2027-02-01-j")]);
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const undo = (h: string, edits: [RegExp | string, string][]) => edits.reduce((x, [a, b]) => (assert.ok(typeof a === "string" ? x.includes(a) : a.test(x), String(a)), x.replace(a, b)), h);
  const head: [string, string] = [`Version 2027-02-01-j, in force from ${day(at)}. Last changed: ${day(at)}`, `Version 2027-02-01-i, in force from ${day(Date.parse(PHONE_AI_TERMS.effectiveAt))}. Last changed: 28 December 2026`];
  assert.equal(undo(raw("terms-2027-02-01-j"), [head, ["/privacy/2027-02-01-j", "/privacy/2027-02-01-i"], [/ {4}<p id="auto-connect">[\s\S]*?<\/p>\n/, ""], [" If you join through your company's Claude, see section 3.", ""]]), raw("terms-2027-02-01-i"));
  assert.equal(
    undo(raw("privacy-2027-02-01-j"), [
      head,
      ["its colleagues can join without signing in here (&ldquo;Joining through Claude&rdquo;).", "that organization can send us its colleagues' names and email addresses, to let them in without signing in here."],
      [" (one you joined through Claude: only after your yes)", ""],
      [/ {6}<li id="auto-connect">[^\n]*<\/li>\n/, ""],
      [/ {6}<li id="left-team">[^\n]*<\/li>\n/, ""]
    ]),
    raw("privacy-2027-02-01-i")
  );
});

await test("set-legal-date.mjs: refuses a day that doesn't exist, a locked version, and no answer about that; else it finds every place", () => {
  const dir = mkdtempSync(join(tmpdir(), "legal-date-"));
  try {
    const run = (time: string, versions: string) => {
      writeFileSync(join(dir, "admin.sh"), `#!/bin/sh\necho '${versions}'\n`, { mode: 0o755 });
      const r = spawnSync("node", [join(ROOT, "scripts/set-legal-date.mjs"), time, "--check"], { encoding: "utf8", env: { ...process.env, OPADMIN: join(dir, "admin.sh") } });
      return { ok: r.status === 0, said: r.stdout + r.stderr };
    };
    const none = '{"versions":[]}';
    const row = (accepted: number, notified: number) => JSON.stringify({ versions: [{ id: AUTO_CONNECT_TERMS.id, accepted, notified }] });
    for (const bad of ["2027-02-30T10:00:00Z", "2026-12-30", "2026-12-30T25:00:00Z", ""]) assert.match(run(bad, none).said, /Give a time in UTC that exists.*nothing changed/, bad);
    assert.match(run("2027-01-02T10:00:00Z", row(1, 0)).said, /is locked \(1 accepted, 0 notified\).*nothing changed/);
    assert.match(run("2027-01-02T10:00:00Z", row(0, 1)).said, /is locked/);
    assert.match(run("2027-01-02T10:00:00Z", "").said, /didn't list the versions.*nothing changed/);
    for (const v of [none, row(0, 0)]) {
      const r = run("2027-01-02T10:00:00Z", v);
      assert.ok(r.ok, r.said);
      assert.equal(r.said.match(/: 2 January 2027/g)?.length, 9);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the terms of 2027-02-01-i: 2027-02-01-h (locked: in force and accepted) plus only AI on companies' phones; its date the same in the files, on /security and in the DPA; how long OpenAI keeps things said the same everywhere, and nowhere promised", async () => {
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const at = Date.parse(PHONE_AI_TERMS.effectiveAt);
  assert.ok(Date.parse(PREFILL_TERMS.effectiveAt) < at && at < Date.parse(X_CHARGED.from), "between -h and -e");
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-i"), raw("privacy-2027-02-01-i")]);
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-h"), raw("privacy-2027-02-01-h")]);
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const back = (h: string) => h.replace(`Version 2027-02-01-i, in force from ${day(at)}.`, `Version 2027-02-01-h, in force from ${day(Date.parse(PREFILL_TERMS.effectiveAt))}.`).replace('<a href="/privacy/2027-02-01-i">', '<a href="/privacy/2027-02-01-h">');
  const undo = (h: string, edits: [RegExp | string, string][]) => edits.reduce((x, [a, b]) => (assert.ok(typeof a === "string" ? x.includes(a) : a.test(x), String(a)), x.replace(a, b)), h);
  assert.equal(
    undo(back(raw("terms-2027-02-01-i")), [
      [", except the AI on your company's phone if you turn it on (section 7)", ""],
      ["7. Email, texts and AI on the phone", "7. Email and texts"],
      [/ {4}<p id="phone-ai">[\s\S]*?rules<\/a> with it\.\n {4}<\/p>\n/, ""]
    ]),
    raw("terms-2027-02-01-h")
  );
  const items = [/\n {6}<li><strong>Phone[^\n]*<\/li>/, /\n {6}<li id="calls">[^\n]*<\/li>/, /\n {6}<li><strong>OpenAI<\/strong>, directly[^\n]*<\/li>/];
  const without = (h: string) => items.reduce((x, r) => (assert.match(x, r), x.replace(r, "")), h);
  assert.equal(without(undo(back(raw("privacy-2027-02-01-i")), [[/\n {6}<li>That a company's owner turned on AI on the phone[^\n]*<\/li>/, ""]])), without(raw("privacy-2027-02-01-h")));
  const says = "OpenAI may keep it for a while. Logs to look into abuse it keeps generally up to 30 days, it says, with exceptions, so it can be longer";
  const row = SUBPROCESSORS.find((s) => s.id === "openai-voice")!;
  assert.equal(row.listedFrom, PHONE_AI_TERMS.effectiveAt.slice(0, 10));
  for (const text of [row.uses!, PHONE_AI_AGREED, raw("privacy-2027-02-01-i"), raw("privacy-2027-02-01-j"), raw("privacy-2027-02-01-e")]) assert.ok(text.includes(says) && !/keeps it up to 30 days/.test(text));
  const dpa = raw("dpa");
  assert.ok(row.uses!.startsWith("Only after your yes, "), "the mark the DPA's section 5 names");
  assert.ok(dpa.includes('id="turned-on"') && dpa.includes('Annex 3 marks some sub-processors "only after your yes"') && dpa.includes("email you at least 30 days before we add or replace one. If you object") && raw("security").includes('one marked "only after your yes" only once'));
});

await test("the terms of 2027-02-01-h: 2027-02-01-f (locked: in force and accepted) plus only the texting form that opens filled in: what the saved company details hold more, that they stay, and the draft the team can read", async () => {
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const v = SCHEDULED_VERSIONS.find((x) => x.id === "2027-02-01-h")!;
  const at = Date.parse(v.effectiveAt);
  assert.ok(Date.parse(SETUP_MEASURE_TERMS.effectiveAt) < at && at < Date.parse(X_CHARGED.from), "between -f and -e");
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-f"), raw("privacy-2027-02-01-f")]);
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [raw("terms-2027-02-01-h"), raw("privacy-2027-02-01-h")]);
  const label = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const back = (h: string) => h.replace(`Version 2027-02-01-h, in force from ${label(at)}. Last changed: 28 December 2026`, `Version 2027-02-01-f, in force from ${label(Date.parse(SETUP_MEASURE_TERMS.effectiveAt))}. Last changed: 27 December 2026`).replace('<a href="/privacy/2027-02-01-h">', '<a href="/privacy/2027-02-01-f">').replace(/<title>(Terms of Service|Privacy Policy) —/, "<title>$1 from 21 December 2026 —");
  assert.equal(back(raw("terms-2027-02-01-h")), raw("terms-2027-02-01-f"));
  // Only these two items differ
  const items = [/\n {6}<li><strong>Company details\.<\/strong>[^\n]*<\/li>/, /\n {6}<li id="texting-registration">[^\n]*<\/li>/];
  const without = (h: string) => items.reduce((x, r) => (assert.match(x, r), x.replace(r, "")), h);
  assert.equal(without(back(raw("privacy-2027-02-01-h"))), without(raw("privacy-2027-02-01-f")));
  for (const f of ["privacy-2027-02-01-h", "privacy-2027-02-01-i", "privacy-2027-02-01-j", "privacy-2027-02-01-k", "privacy-2027-02-01-l", "privacy-2027-02-01-m", "privacy-2027-02-01-e", "privacy"]) {
    const [details, texting] = items.map((r) => raw(f).match(r)![0]);
    for (const want of ["legal form, trade name, tax or registration number and the role in it of the person named", "or registration to text US numbers", "we can fill in other forms here with them for you, such as the one for our data processing agreement", "If another company of yours has no details of its own, we use the ones you last saved under your account's email address there too.", "We keep them until you delete them there, delete that company, or hand it over to someone whose email address isn't the one in them."]) assert.ok(details.includes(want), `${f}: ${want}`);
    for (const want of ["The page opens with what we have on record", "Everyone in the company can read and change that file; it goes to the trash after your yes, and without a yes it stays until someone deletes it.", "after your yes to the price, what is on the page goes to Twilio", "what you filled in on the page after 90 days", "Your saved company details stay until you delete them."]) assert.ok(texting.includes(want), `${f}: ${want}`);
    assert.ok(!texting.includes("then we delete them here"), f);
  }
});

await test("2027-02-01-h goes live only with #1044, on a real date (fails until the release sets it: research/notice-mailer.md has the steps)", async () => {
  assert.ok(existsSync(join(ROOT, "src/platform/form-prefill.ts")), "#1044's code isn't here: merge its head into this branch, and ship both in one release");
  assert.notEqual(PREFILL_TERMS.effectiveAt, PREFILL_PLACEHOLDER, "PREFILL_TERMS still has its placeholder date: set it to the start of the release");
});

await test("the terms of 2027-02-01-f: 2027-02-01-d (published, locked from its date) plus only what measuring the setup plan keeps, the texts we send people who asked for them (word for word the live page's), our own recorded calls, registering to text US numbers, and every cookie named; its date in one place, the files say the same day", async () => {
  const at = Date.parse(SETUP_MEASURE_TERMS.effectiveAt);
  const day = new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const t = versionPage("/terms/2027-02-01-f")!;
  const p = versionPage("/privacy/2027-02-01-f")!;
  assert.deepEqual([t.html, p.html], [raw("terms-2027-02-01-f"), raw("privacy-2027-02-01-f")]);
  assert.ok(Date.parse(ORDER_TERMS.effectiveAt) < at && at < Date.parse(X_CHARGED.from), "between -d and -e");
  assert.deepEqual([legalPageAt("terms", at - 1), legalPageAt("privacy", at - 1)], [raw("terms-2027-02-01-d"), raw("privacy-2027-02-01-d")]);
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [t.html, p.html]);
  const dDay = new Date(Date.parse(ORDER_TERMS.effectiveAt)).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const head = (id: string, eff: string, changed: string) => `<p class="updated">Version ${id}, in force from ${eff}. Last changed: ${changed}</p>`;
  const back = (h: string) => h.replace(head("2027-02-01-f", day, "27 December 2026"), head("2027-02-01-d", dDay, "25 December 2026")).replace('<a href="/privacy/2027-02-01-f">', '<a href="/privacy/2027-02-01-d">');
  const line = /\n {6}<li>To measure the setup plan [^\n]*<\/li>/;
  // What it adds, each word for word the live page's: the retention line, and where the page said otherwise before
  const added: [RegExp, string][] = [
    [line, ""],
    [/ The totals are deleted after 90 days; only two 14-day totals per setup item stay longer \(see How long we keep it\)\./, " The totals are deleted after 90 days."],
    [/\n {6}<li id="texts"><strong>Texts from us\.<\/strong>[^\n]*<\/li>/, ""],
    // Calls with our own number (the Firmkit company's phone app, which records them)
    [/\n {6}<li id="calls"><strong>Calls with us\.<\/strong>[^\n]*<\/li>/, ""],
    [/\n {6}<li>Calls with us \(Firmkit\): the sound 30 days; [^\n]*<\/li>/, ""],
    [/the AI models apps use, and those that write out and sum up our calls with you \(Workers AI\)/, "the AI models apps use (Workers AI)"],
    [/\n {6}<li><strong>OpenAI<\/strong>, directly: once an AI answers or makes our own calls with you [^\n]*<\/li>/, ""],
    [/, and the text of our calls with you when we use it there \(&ldquo;Calls with us&rdquo;\)/, ""],
    [/ to count the fee and to measure the setup plan \(see How long we keep it\)\./, " to count the fee."]
  ];
  for (const [r] of added) assert.ok(r.test(raw("privacy-2027-02-01-f")), `in -f: ${r}`);
  for (const [r] of added) assert.equal(raw("privacy-2027-02-01-f").match(r)?.[0], raw("privacy").match(r)?.[0], `the live page's: ${r}`);
  assert.match(raw("privacy-2027-02-01-f"), /when it was planned \(its place, and whether you, a teammate, a routine or our default chose it\), done or dropped, and two 14-day totals around it of the company's visitors, form submissions and payments \(how many, and what they brought per currency\)/);
  assert.match(raw("privacy-2027-02-01-f"), /Nothing about a visitor or customer: no names, emails or ids\. Until the company is deleted\./);
  const twilio = "; and the texts you asked us for (section 2, &ldquo;Texts from us&rdquo;), and our calls with you (&ldquo;Calls with us&rdquo;)";
  for (const f of ["privacy-2027-02-01-f", "privacy-2027-02-01-h", "privacy-2027-02-01-i", "privacy-2027-02-01-j", "privacy-2027-02-01-k", "privacy-2027-02-01-l", "privacy-2027-02-01-m", "privacy-2027-02-01-e"]) assert.ok(raw(f).includes(twilio), `${f}: the Twilio line`);
  // Registering to text US numbers: there before it opens, so the version people read then has it
  // The cookies: every one named, op_start gone (the test below looks for them in the code)
  const cookies = /<h3>\d+\. Cookies<\/h3>\n[\s\S]*?(?=\n {4}<h3>)/;
  const cookiesOf = (f: string) => raw(f).match(cookies)![0].replace(/<h3>.*<\/h3>/, "");
  for (const f of ["privacy-2027-02-01-h", "privacy-2027-02-01-i", "privacy-2027-02-01-j", "privacy-2027-02-01-k", "privacy-2027-02-01-l", "privacy-2027-02-01-m", "privacy-2027-02-01-e", "privacy"]) assert.equal(cookiesOf(f), cookiesOf("privacy-2027-02-01-f"), `the same cookies: ${f}`);
  const register = /\n {6}<li id="texting-registration"><strong>Registering to text US numbers\.<\/strong> Once we offer this, [^\n]*<\/li>/;
  assert.ok(register.test(raw("privacy-2027-02-01-f")));
  assert.equal(added.reduce((h, [r, was]) => h.replace(r, was), back(raw("privacy-2027-02-01-f"))).replace(twilio, "").replace(register, "").replace(cookies, () => raw("privacy-2027-02-01-d").match(cookies)![0]), raw("privacy-2027-02-01-d"));
  const texts = / {4}<p id="texts">[\s\S]*?<\/p>\n/;
  assert.equal(raw("terms-2027-02-01-f").match(texts)?.[0], raw("terms").match(texts)?.[0], "the live terms' part on texts");
  assert.equal(back(raw("terms-2027-02-01-f")).replace(texts, "").replace("7. Email and texts<", "7. Email<"), raw("terms-2027-02-01-d"));
  // What the carriers look for before they let us text US numbers (Twilio's toll-free verification), on every page served from -f on
  const flat = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const v of ["", "-2027-02-01-f", "-2027-02-01-h", "-2027-02-01-i", "-2027-02-01-j", "-2027-02-01-k", "-2027-02-01-l", "-2027-02-01-m", "-2027-02-01-e"]) {
    for (const page of ["terms", "privacy"]) for (const want of ["tick the box for texts", "Message frequency varies.", "Message and data rates may apply.", "Reply STOP to stop the texts, or HELP for help"]) assert.ok(flat(raw(page + v)).includes(want), `${page}${v}: ${want}`);
    assert.ok(flat(raw("privacy" + v)).includes("We don't sell or share your mobile number or your consent to get texts (SMS opt-in data) with third parties for marketing purposes"), `privacy${v}`);
  }
  assert.doesNotMatch(raw("privacy-2027-02-01-d"), line, "-d stays as published");
});

await test("every cookie our code sets is named in the newest privacy pages, with none that is gone", async () => {
  const named = new Set<string>();
  const files = (readdirSync(join(ROOT, "src"), { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
  for (const f of files) {
    const code = readFileSync(join(ROOT, "src", f), "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
    // Its name: a constant or function called ...COOKIE or cookie..., with "op_..." or "fk_..."
    const here = [...code.matchAll(/cookie\w*\b[^\n;]*?["'`]((?:__Host-)?(?:op|fk)_[a-z_]+)["'`]/gi)].map((m) => m[1]);
    here.forEach((n) => named.add(n));
    // One written here has its name here, or comes from a file that is looked at
    const writes = /; ?Path=\/|hostCookie\(url, /.test(code);
    const imported = /import \{[^}]*\w*COOKIE\w*[^}]*\}/.test(code);
    if (writes) assert.ok(here.length || imported || /better-auth\.session_token/.test(code), `${f} sets a cookie whose name this test can't find: call its constant ...COOKIE`);
  }
  // op_start: only ended now (start-flow.ts dropStartAnswer)
  const gone = ["__Host-op_start", "op_start"];
  const bare = [...named].filter((n) => !gone.includes(n));
  assert.ok(bare.length >= 15, `found only ${bare.join(", ")}`);
  for (const f of ["privacy-2027-02-01-f", "privacy-2027-02-01-h", "privacy-2027-02-01-i", "privacy-2027-02-01-j", "privacy-2027-02-01-k", "privacy-2027-02-01-l", "privacy-2027-02-01-m", "privacy-2027-02-01-e", "privacy"]) {
    const text = readFileSync(join(ROOT, `public/${f}.html`), "utf8");
    for (const n of [...bare, "better-auth.session_token", "better-auth.session_data", "better-auth.state"]) assert.ok(new RegExp(`(?<![a-z_])${n.replace(/^__Host-(?=op_waitlist)/, "").replace(/\./g, "\\.")}(?![a-z_])`).test(text), `${f}: the cookie ${n} isn't named (section Cookies: what it is for, how long it stays)`);
    assert.ok(!text.includes("op_start"), `${f}: op_start isn't set any more`);
  }
  console.log("     " + bare.sort().join(", "));
});

await test("the terms of 2027-02-01-d: 2027-02-01-c (published, locked from its date) plus only orders in other companies' apps; -b and -c don't have them; the limits are the code's; its hashes as the admin publishes them", async () => {
  // (its date has one place in the code; the two files say the same day)
  const at = Date.parse(ORDER_TERMS.effectiveAt);
  const day = new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const raw = (f: string) => readFileSync(join(ROOT, `public/${f}.html`), "utf8");
  const t = versionPage("/terms/2027-02-01-d")!;
  const p = versionPage("/privacy/2027-02-01-d")!;
  assert.ok(t.page === "terms" && p.page === "privacy");
  assert.deepEqual([t.html, p.html], [raw("terms-2027-02-01-d"), raw("privacy-2027-02-01-d")]);
  assert.equal(legalPageAt("terms", at - 1), raw("terms-2027-02-01-c"), "2027-02-01-c until the date");
  assert.deepEqual([legalPageAt("terms", at), legalPageAt("privacy", at)], [t.html, p.html]);
  // Nothing else changed: without what it adds, it is 2027-02-01-c byte for byte. The added text is the live page's, word for word
  const head = (id: string, eff: string, changed: string) => `<p class="updated">Version ${id}, in force from ${eff}. Last changed: ${changed}</p>`;
  const back = (h: string, page: string, add: [RegExp, string][]) =>
    add.reduce((x, [r, was]) => {
      assert.match(x, r);
      assert.equal(raw(page).match(r)?.[0], x.match(r)![0], `${page}: ${r}`);
      return x.replace(r, was);
    }, h.replace(head("2027-02-01-d", day, "25 December 2026"), head("2027-02-01-c", "23 December 2026", "24 December 2026")).replace('<a href="/privacy/2027-02-01-d">', '<a href="/privacy/2027-02-01-c">'));
  assert.equal(
    back(t.html, "terms", [
      [/ {4}<p>\n {6}<strong>Orders in other apps\.<\/strong>[\s\S]*?<\/p>\n/, ""],
      [/accepting a company or a team, and orders in\n {6}other companies' apps \(section \d+\)\. You use it at your own risk:/, "and accepting a company or a team. You use it\n      at your own risk:"],
      [/\(or allow it on your account page\)/, "(or allow it on its own page)"]
    ]),
    raw("terms-2027-02-01-c")
  );
  assert.equal(
    back(p.html, "privacy", [
      [/ An order you say yes to in the chat does the same[^<]*(?=<\/li>)/, ""],
      [/ For an order in another company's app the question holds[^<]*(?=<\/li>)/, ""]
    ]),
    raw("privacy-2027-02-01-c")
  );
  for (const f of ["terms-2027-02-01", "privacy-2027-02-01"]) for (const v of ["", "-b", "-c"]) assert.doesNotMatch(raw(f + v), /Orders in other apps|An order you say yes/, f + v);
  const flat = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // The section it names is the one it is in
  const section = t.html.match(/apps \(section (\d+)\)/)![1];
  assert.equal([...t.html.slice(0, t.html.indexOf("Orders in other apps.")).matchAll(/<h3[^>]*>(\d+)\./g)].at(-1)![1], section);
  for (const f of ["terms-2027-02-01-d", "terms"]) {
    const s = flat(raw(f));
    assert.ok(s.includes(`At most about €${orderBounds("eur")!.max / 100} an order, ${ORDERS_PER_DAY} orders and about €${ORDER_CENTS_PER_DAY / 100} a day`), f);
    for (const want of ["the exact price, the card, the seller, what the seller says it is (its words, not checked by us) and everything that is sent", "If that refund fails, we keep trying, and we tell you, the seller and a person at our side; until it works the money is with the seller.", "the order may be placed: we tell the same people, and the payment is held. It is no credit in that app, and it isn't refunded until the seller or we settle it.", "To get the price, it sends the seller the request, with any name or delivery address in it: the seller has that before your yes, also when you then say no."]) assert.ok(s.includes(want), `${f}: ${want}`);
  }
  for (const f of ["privacy-2027-02-01-d", "privacy"]) assert.match(flat(raw(f)), /The seller has that already from the question for the price, before your yes, also when you then say no: any name or delivery address in it too\./, f);
  for (const f of ["privacy-2027-02-01-d", "privacy"]) assert.match(flat(raw(f)), /and when you said yes, for about two days\. For an order in another company's app the question holds what you order and everything that is sent, such as a delivery address; we also send it to you in the email about that order\./, f);
  // What they agree to at the switch, and every page that says what the switch does, name orders
  assert.match(CONFIRM_RISK, /order in other companies' apps with your saved card/);
  for (const f of ["public/security.html", "src/platform/pages/help.ts", "src/platform/pages/capabilities.ts", "src/platform/pages/clients.ts"]) {
    const s = readFileSync(join(ROOT, f), "utf8");
    assert.equal((s.match(/in other companies' apps/g) || []).length >= (f.includes("clients") ? 3 : 1), true, f);
  }
  assert.doesNotMatch(t.html + p.html, /\{\{|<!--\/?if:/);
  const anyEnv = { ...env, STRIPE_TAX: "1", FEE_FLAT_FROM: "2027-02-01T00:00:00Z", PRICING_V3_BILLING_FROM: "2027-02-01T00:00:00Z" };
  assert.deepEqual([await renderLegalPage("terms", t.html, anyEnv), await renderLegalPage("privacy", p.html, anyEnv)], [t.html, p.html]);
  assert.deepEqual(await liveTermsHashes(env, at), { terms: await sha256Hex(t.html), privacy: await sha256Hex(p.html) });
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
