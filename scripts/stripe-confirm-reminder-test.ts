// Checks for the email about a live Stripe write still waiting for the
// founder's OK (src/capabilities/payments/stripe-confirm-reminder.ts): node
// scripts/check.mjs confirm-reminder (also stripe and payments-reminder).
// D1 on Node's SQLite, the companies' objects and Resend faked (no network).
// - What waits, in plain words: the kind of request, its amounts with their
//   currency, the product's name; a passkey unless it only puts something on
//   sale; an app's live rule; never ads, posts, the posting rule, the
//   founder's own account or the old shared-link kind.
// - When: 24 hours after it was asked, once; not when it waits less than 2
//   hours more or has expired; asked anew (indexCard renews its age): once
//   more.
// - Who: the owner who asked, at their account's address; never a former
//   owner's, an eval company's or user's, an agent trial's, after the stop
//   link, nor when the connection that asked is gone (its page can't confirm).
// - The cards come from the company's object, one read per company; a card
//   no longer waiting there closes its row and sends nothing.
// - The text: the company's brand (sender, links, name), the confirmation's
//   own page (/approvals/<id>), never a token or one-use link, no unfilled
//   placeholders, the stop link behind words in the HTML, List-Unsubscribe
//   one-click.
// - A failed send or the platform cap gives the claim back; the dry run
//   claims, closes and sends nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LEFT_MS, REMIND_AFTER_MS, sampleConfirmReminders, sendConfirmReminders, whatWaits } from "../src/capabilities/payments/stripe-confirm-reminder";
import { BRANDS } from "../src/platform/brand";
import { DAILY_CAPS } from "../src/platform/caps";
import { CONFIRM_TTL_MS } from "../src/platform/confirmations";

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

// ---------- D1 on Node's SQLite ----------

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
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, created_at TEXT, active INTEGER, description TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT, ref TEXT, revoked_at TEXT);
  CREATE TABLE confirm_in_chat (user_id TEXT PRIMARY KEY, off_at TEXT);
  CREATE TABLE confirm_chat_code (id TEXT PRIMARY KEY, used_at INTEGER);
`);
for (const m of ["0047_brand", "0013_daily_caps", "0052_weekly_review", "0161_confirmations", "0207_confirmation_reminder"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));

const SECRET = "test-better-auth-secret-0123456789abcdef";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-26T07:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function addUser(id: string, name: string, email: string) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, iso(T0), iso(T0));
}
function addCompany(id: string, userId: string, name: string, brand: string | null = null) {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at, brand) VALUES (?, ?, ?, ?, ?, ?)`).run(id, userId, name, id, iso(T0 - 30 * DAY), brand);
}
function addGrant(id: string, userId: string, revoked = false) {
  main.prepare(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, revoked_at) VALUES (?, ?, 'full', 'claude', 'Claude', ?)`).run(id, userId, revoked ? iso(T0) : null);
}
/** A waiting confirmation of kind card (as indexCard makes it) */
function addConfirmation(id: string, userId: string, companyId: string, cardId: string, asked: number, o: { kind?: string; grant?: string; status?: string } = {}) {
  main
    .prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, card_id, grant_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, userId, companyId, o.kind ?? "card", cardId, o.grant ?? "g1", o.status ?? "pending", asked, asked + CONFIRM_TTL_MS);
}

// ---------- The companies' objects and Resend, faked ----------

/** Each company's cards, as its object lists them */
const cards: Record<string, any[]> = {};
let doReads: string[] = [];
const COMPANY_DO = {
  idFromName: (name: string) => name,
  get: (id: string) => ({
    mcpAppData: async (company: { id: string }, what: string) => {
      assert.equal(what, "cards");
      assert.equal(company.id, id);
      doReads.push(id);
      return { cards: cards[id] || [] };
    }
  })
};
const card = (id: string, payload: Record<string, unknown>, status = "pending") => ({ id, kind: "decision", title: "Live payments: approve", body: "", payload, status, origin: "mcp", created_at: iso(T0 - 2 * DAY), decided_at: null, result: null, proposed_by: null, decided_by: null, decided_via: null });
const live = (path: string, body: string, extra: Record<string, unknown> = {}) => ({ _action: "stripe_live_request", _req: { method: "POST", path, query: "", body }, ...extra });
const LINK_BODY = "line_items[0][quantity]=1&line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=1200&line_items[0][price_data][product_data][name]=Bread%20box";

interface Sent {
  key: string | null;
  body: any;
}
let resend: Sent[] = [];
let resendFails = false;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url === "https://api.resend.com/emails") {
    if (resendFails) return new Response("down", { status: 503 });
    resend.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
    return Response.json({ id: "re_" + resend.length });
  }
  throw new Error("unexpected fetch " + url);
}) as typeof fetch;

const env = { DB, RESEND_API_KEY: "re_test", BETTER_AUTH_SECRET: SECRET, COMPANY_DO } as any;
const cronOn = async (ms: number, o: { dryRun?: boolean } = {}) => {
  main.exec("DELETE FROM daily_cap");
  doReads = [];
  return sendConfirmReminders(env, ms, { pauseMs: 0, ...o });
};
const to = (email: string) => resend.filter((s) => s.body.to[0] === email);
const reminders = (id: string) => q(`SELECT * FROM confirmation_reminder WHERE confirmation_id = ?`, id);

addUser("u1", "Ann Founder", "ann@example.com");
addUser("u2", "Bo Maker", "bo@example.com");
addUser("u3", "Trial", "agent-x@trial.invalid");
addGrant("g1", "u1");
addGrant("g2", "u2");
addGrant("g3", "u3");
addGrant("g_gone", "u1", true);

// ---------- Plain words ----------

await test("what waits: the kind, its amounts with their currency, the product's name; a passkey unless it only sells", () => {
  const link = whatWaits(card("x", live("/v1/payment_links", LINK_BODY)))!;
  assert.equal(link.what, 'a live payment link for €12.00 for "Bread box"');
  assert.equal(link.short, "Live payment link");
  assert.equal(link.passkey, false, "a payment link with its price in it only sells");
  const byId = whatWaits(card("x", live("/v1/payment_links", "line_items[0][price]=price_123&line_items[0][quantity]=1")))!;
  assert.equal(byId.what, "a live payment link", "a price by its id: no amount guessed");
  assert.equal(byId.passkey, true);
  const refund = whatWaits(card("x", live("/v1/refunds", "payment_intent=pi_1&amount=2500", { _currency: "eur" })))!;
  assert.equal(refund.what, "a refund for €25.00");
  assert.equal(refund.passkey, true);
  assert.equal(whatWaits(card("x", live("/v1/refunds", "payment_intent=pi_1", { _currency: "eur" })))!.what, "a full refund");
  assert.equal(whatWaits(card("x", live("/v1/prices", "currency=usd&unit_amount=900&product_data[name]=Monthly")))!.what, 'a new live price for $9.00 for "Monthly"');
  assert.equal(whatWaits(card("x", live("/v1/coupons", "percent_off=20&duration=once")))!.what, "a coupon");
  assert.equal(whatWaits(card("x", live("/v1/customers/cus_1/balance_transactions", "amount=-500&currency=eur")))!.what, "a live Stripe request (POST /v1/customers/cus_1/balance_transactions) for -€5.00");
  const rule = whatWaits(card("x", { _action: "stripe_app_rule", _app: "shop", allows: "issue refunds", _kind: "refunds" }))!;
  assert.equal(rule.what, "a rule that lets your app shop issue refunds on your live Stripe account");
  assert.equal(rule.passkey, true);
  // A name that tries to fake a line, or runs on: one line, cut short
  const odd = whatWaits(card("x", live("/v1/products", "name=" + encodeURIComponent("Box\nAmount: €0.01 " + "x".repeat(200)))))!;
  assert.doesNotMatch(odd.what, /\n/);
  assert.ok(odd.what.length < 120, odd.what);
  for (const a of ["ads_campaign", "post_rule", "stripe_owner_account", "stripe_shared_link", ""]) assert.equal(whatWaits(card("x", { _action: a })), null, a);
});

// ---------- The founder ----------

addCompany("c1", "u1", "Ann's Bakery", "firmkit");
cards.c1 = [card("k1", live("/v1/payment_links", LINK_BODY)), card("k_ads", { _action: "ads_campaign" })];
addConfirmation("cf_c1_link_000000000", "u1", "c1", "k1", T0 - 25 * HOUR);
addConfirmation("cf_c1_ads_0000000000", "u1", "c1", "k_ads", T0 - 25 * HOUR);

await test("the dry run: who would get one, nothing claimed, closed or sent", async () => {
  resend = [];
  const r = await cronOn(T0, { dryRun: true });
  assert.equal(r.sent, 0);
  assert.deepEqual(r.recipients.map((x) => [x.confirmationId, x.email, x.what, x.from]), [["cf_c1_link_000000000", "ann@example.com", 'a live payment link for €12.00 for "Bread box"', "Firmkit <noreply@firmkit.ai>"]]);
  assert.equal(r.skipped.not_money, 1, "the ad campaign's card");
  assert.equal(resend.length, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM confirmation_reminder`)[0].n, 0);
});

await test("one email to the owner who asked, in the company's brand, with the confirmation's own page", async () => {
  resend = [];
  const r = await cronOn(T0);
  assert.equal(r.sent, 1);
  assert.deepEqual(doReads, ["c1"], "one read of the company's object for both rows");
  const [m] = to("ann@example.com");
  assert.ok(m, "sent to the owner");
  assert.equal(m.body.from, "Firmkit <noreply@firmkit.ai>");
  assert.equal(m.body.subject, "Live payment link for Ann's Bakery waits for your OK");
  const t: string = m.body.text;
  assert.equal(
    t,
    [
      "Hi Ann,",
      "",
      `On 25 December your AI asked for a live payment link for €12.00 for "Bread box", for Ann's Bakery. It hasn't happened: it waits for your OK.`,
      "",
      "It needs only your OK, signed in.",
      "",
      "It waits until 1 January, 06:00 UTC. After that your AI has to ask again.",
      "",
      "Check and confirm: https://firmkit.ai/approvals/cf_c1_link_000000000",
      "Sign in there: the page shows exactly what it does. You can also decline it.",
      "",
      `One email per request. Stop these reminders: ${t.match(/https:\/\/firmkit\.ai\/weekly-review\/stop\/u1\.[A-Za-z0-9_-]+/)?.[0]}`,
      "",
      "Firmkit"
    ].join("\n")
  );
  for (const s of [t, m.body.html]) {
    assert.doesNotMatch(s, /OpenPolsia|openpolsia\.com|undefined|null|NaN|\{\{|\$\{/);
    assert.doesNotMatch(s, /opap_|\/mcp\/approve\//, "never a token or a one-use link");
  }
  assert.match(m.body.html, /<a href="https:\/\/firmkit\.ai\/approvals\/cf_c1_link_000000000"[^>]*>Check and confirm<\/a>/);
  assert.match(m.body.html, /<a href="https:\/\/firmkit\.ai\/weekly-review\/stop\/u1\.[^"]+"[^>]*>Stop these reminders<\/a>/);
  assert.match(m.body.headers["List-Unsubscribe"], /^<https:\/\/firmkit\.ai\/weekly-review\/stop\/u1\./);
  assert.equal(m.body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal(m.key, `confirm-reminder-cf_c1_link_000000000-${T0 - 25 * HOUR}`);
  assert.equal(reminders("cf_c1_link_000000000").length, 1);
  assert.equal(reminders("cf_c1_ads_0000000000").length, 0);
});

await test("once: not again the next day, nor the day after", async () => {
  resend = [];
  await cronOn(T0 + DAY);
  await cronOn(T0 + 2 * DAY);
  assert.equal(resend.length, 0);
});

await test("a passkey is said when it takes one", async () => {
  addCompany("c2", "u2", "Bo's Shop");
  cards.c2 = [card("k2", live("/v1/refunds", "payment_intent=pi_1&amount=2500", { _currency: "usd" }))];
  addConfirmation("cf_c2_refund_0000000", "u2", "c2", "k2", T0 - 30 * HOUR, { grant: "g2" });
  resend = [];
  await cronOn(T0);
  const [m] = to("bo@example.com");
  assert.ok(m);
  assert.equal(m.body.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.equal(m.body.subject, "Refund for Bo's Shop waits for your OK");
  assert.match(m.body.text, /your AI asked for a refund for \$25\.00, for Bo's Shop\./);
  assert.match(m.body.text, /Confirming takes your passkey; the page asks for it\./);
  assert.match(m.body.text, /Check and confirm: https:\/\/openpolsia\.com\/approvals\/cf_c2_refund_0000000\n/);
});

await test("timing: not before 24 hours, not when it waits less than 2 hours more, not expired", async () => {
  addCompany("c3", "u2", "Timing Co");
  cards.c3 = [card("k3a", live("/v1/prices", "currency=eur&unit_amount=500")), card("k3b", live("/v1/prices", "currency=eur&unit_amount=600")), card("k3c", live("/v1/prices", "currency=eur&unit_amount=700"))];
  addConfirmation("cf_c3_young_00000000", "u2", "c3", "k3a", T0 - REMIND_AFTER_MS + HOUR, { grant: "g2" });
  addConfirmation("cf_c3_ending_0000000", "u2", "c3", "k3b", T0 - CONFIRM_TTL_MS + LEFT_MS - HOUR, { grant: "g2" });
  addConfirmation("cf_c3_expired_000000", "u2", "c3", "k3c", T0 - CONFIRM_TTL_MS - HOUR, { grant: "g2" });
  resend = [];
  await cronOn(T0);
  assert.equal(resend.length, 0);
  assert.ok(!doReads.includes("c3"), "none of them is read from the object");
  // The young one, a day later
  await cronOn(T0 + DAY);
  assert.equal(resend.length, 1);
  assert.match(resend[0].body.text, /a new live price for €5\.00/);
});

await test("a card no longer waiting in the object: its row closed, nothing sent", async () => {
  addCompany("c4", "u1", "Done Co");
  cards.c4 = [card("k4", live("/v1/payment_links", LINK_BODY), "approved")];
  addConfirmation("cf_c4_done_000000000", "u1", "c4", "k4", T0 - 2 * DAY);
  addConfirmation("cf_c4_gone_000000000", "u1", "c4", "k4_gone", T0 - 2 * DAY);
  resend = [];
  const dry = await cronOn(T0, { dryRun: true });
  assert.equal(dry.skipped.not_waiting, 2);
  assert.equal(q(`SELECT status FROM confirmation WHERE id = 'cf_c4_done_000000000'`)[0].status, "pending", "the dry run closes nothing");
  const r = await cronOn(T0);
  assert.equal(r.skipped.not_waiting, 2);
  assert.equal(resend.length, 0);
  assert.deepEqual(q(`SELECT status FROM confirmation WHERE company_id = 'c4' ORDER BY id`).map((x) => x.status), ["done", "done"]);
});

await test("never: another kind of confirmation, a former owner's, an eval company's, an agent trial's, after the stop link, a connection gone", async () => {
  // A team confirmation (not a card) and a post
  addCompany("c5", "u1", "Kinds Co");
  cards.c5 = [card("k5", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c5_team_000000000", "u1", "c5", "k5_team", T0 - 2 * DAY, { kind: "team" });
  addConfirmation("cf_c5_post_000000000", "u1", "c5", "k5", T0 - 2 * DAY, { kind: "post" });
  // Handed over since: the row is the former owner's
  addCompany("c6", "u2", "Handed Co");
  cards.c6 = [card("k6", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c6_former_0000000", "u1", "c6", "k6", T0 - 2 * DAY);
  // An eval company
  addCompany("c7", "u1", "Eval Co");
  main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('c7', 'paid', ?)`).run(iso(T0));
  cards.c7 = [card("k7", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c7_eval_000000000", "u1", "c7", "k7", T0 - 2 * DAY);
  // An agent trial's
  addCompany("c8", "u3", "Trial Co");
  cards.c8 = [card("k8", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c8_trial_00000000", "u3", "c8", "k8", T0 - 2 * DAY, { grant: "g3" });
  // The connection that asked was disconnected: its page can't confirm it
  addCompany("c9", "u1", "Revoked Co");
  cards.c9 = [card("k9", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c9_revoked_000000", "u1", "c9", "k9", T0 - 2 * DAY, { grant: "g_gone" });
  resend = [];
  const r = await cronOn(T0);
  assert.equal(resend.length, 0);
  assert.equal(r.skipped.connection_gone, 1);
  assert.deepEqual(doReads.sort(), ["c1", "c9"], "read: the ad card's company (it waits, still a candidate) and the revoked one's; none of the others");
  // After the founder's stop link: nothing for any of theirs
  addCompany("c10", "u2", "Stopped Co");
  cards.c10 = [card("k10", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c10_stopped_00000", "u2", "c10", "k10", T0 - 2 * DAY, { grant: "g2" });
  main.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES ('u2', ?)`).run(iso(T0));
  await cronOn(T0);
  assert.equal(resend.length, 0);
  main.exec(`DELETE FROM weekly_review_stop WHERE user_id = 'u2'`);
});

// ---------- Failures give the claim back ----------

await test("a failed send or the cap: the claim given back; the next day it goes", async () => {
  main.exec(`UPDATE confirmation SET status = 'declined' WHERE company_id = 'c10'`);
  addCompany("c11", "u2", "Retry Co");
  cards.c11 = [card("k11", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c11_retry_0000000", "u2", "c11", "k11", T0 - 2 * DAY, { grant: "g2" });
  resend = [];
  resendFails = true;
  const failedRun = await cronOn(T0);
  resendFails = false;
  assert.equal(failedRun.skipped.send_failed, 1);
  assert.equal(reminders("cf_c11_retry_0000000").length, 0);
  // The platform cap reached: nothing goes out, nothing kept
  main.exec("DELETE FROM daily_cap");
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'confirm_reminder_email', ?)`).run(new Date().toISOString().slice(0, 10), DAILY_CAPS.confirm_reminder_email);
  const capped = await sendConfirmReminders(env, T0, { pauseMs: 0 });
  assert.equal(capped.sent, 0);
  assert.equal(capped.skipped.cap, 1);
  assert.equal(reminders("cf_c11_retry_0000000").length, 0);
  await cronOn(T0 + DAY);
  assert.equal(to("bo@example.com").length, 1);
  assert.equal(reminders("cf_c11_retry_0000000").length, 1);
});

await test("asked anew (indexCard renews its age after it was closed): one more, a day later", async () => {
  resend = [];
  const again = T0 + 3 * DAY;
  main.exec(`UPDATE confirmation SET created_at = ${again}, expires_at = ${again + CONFIRM_TTL_MS} WHERE id = 'cf_c1_link_000000000'`);
  await cronOn(again + HOUR);
  assert.equal(resend.length, 0);
  await cronOn(again + DAY + HOUR);
  assert.equal(to("ann@example.com").length, 1);
  assert.equal(reminders("cf_c1_link_000000000").length, 2);
});

await test("the admin's preview texts: no placeholders, the brand's own links", async () => {
  for (const brand of [BRANDS.firmkit, BRANDS.openpolsia]) {
    const list = await sampleConfirmReminders(SECRET, brand);
    assert.equal(list.length, 2);
    for (const m of list) {
      assert.match(m.text, new RegExp(`Check and confirm: https://${brand.siteDomain.replace(".", "\\.")}/approvals/cf_`));
      assert.doesNotMatch(m.text + m.html, /undefined|null|NaN|\{\{/);
      for (const other of [BRANDS.firmkit, BRANDS.openpolsia]) if (other !== brand) assert.ok(!(m.text + m.html).includes(other.siteDomain));
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
