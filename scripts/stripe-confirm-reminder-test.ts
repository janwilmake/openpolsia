// Checks for the email about a live Stripe write still waiting for the
// founder's OK (src/capabilities/payments/stripe-confirm-reminder.ts): node
// scripts/check.mjs confirm-reminder (also stripe and payments-reminder).
// D1 on Node's SQLite, the companies' objects and Resend faked (no network).
// - What waits, in plain words: the kind of request, its amounts with their
//   currency, the product's name (defanged: no address a mail app links), a
//   coupon as a discount; who asked (the AI, or an app); a passkey unless it
//   only puts something on sale; an app's live rule; never ads, posts, the
//   posting rule, the founder's own account or the old shared-link kind.
// - When: 24 hours after it was asked, once; not when it waits less than 2
//   hours more or has expired; asked anew (indexCard renews its age): once
//   more. What never gets one (not money, its connection gone) is marked
//   for that ask and not read again.
// - Who: the owner who asked, at their account's address; never a former
//   owner's, an eval company's, an agent trial's, after the stop link.
// - At most one email per founder a run: one request, its own page; several,
//   a line each and the inbox.
// - The cards come from the company's object, one read per company, each
//   within its time; a card no longer waiting there closes its row; one
//   decided between the read and the send isn't in it.
// - The text: the brand (sender, links, name), never a token or one-use
//   link, no unfilled placeholders, the stop link behind words in the HTML,
//   List-Unsubscribe one-click.
// - The claim is given back only when nothing can have gone out (the cap);
//   kept when the provider refused or didn't answer. The dry run claims,
//   marks, closes and sends nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LEFT_MS, REMIND_AFTER_MS, defanged, sampleConfirmReminders, sendConfirmReminders, whatWaits } from "../src/capabilities/payments/stripe-confirm-reminder";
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

function addUser(id: string, name: string, email: string, brand: string | null = null) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 1, ?, ?, ?)`).run(id, name, email, iso(T0), iso(T0), brand);
}
function addCompany(id: string, userId: string, name: string, brand: string | null = null) {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at, brand) VALUES (?, ?, ?, ?, ?, ?)`).run(id, userId, name, id, iso(T0 - 30 * DAY), brand);
}
function addGrant(id: string, userId: string, revoked = false) {
  main.prepare(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, revoked_at) VALUES (?, ?, 'full', 'claude', 'Claude', ?)`).run(id, userId, revoked ? iso(T0) : null);
}
/** A waiting confirmation of kind card (as indexCard makes it) */
function addConfirmation(id: string, userId: string, companyId: string, cardId: string, asked: number, o: { kind?: string; grant?: string } = {}) {
  main
    .prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, card_id, grant_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .run(id, userId, companyId, o.kind ?? "card", cardId, o.grant ?? `g_${userId}`, asked, asked + CONFIRM_TTL_MS);
}
const row = (id: string) => q(`SELECT status, created_at, reminded_for FROM confirmation WHERE id = ?`, id)[0];
const handled = (id: string) => row(id).reminded_for === row(id).created_at;

// ---------- The companies' objects and Resend, faked ----------

/** Each company's cards, as its object lists them */
const cards: Record<string, any[]> = {};
/** Run while a company's object is read (a decision meanwhile), or a read that never answers */
const onRead: Record<string, () => void> = {};
const hangs = new Set<string>();
let doReads: string[] = [];
const COMPANY_DO = {
  idFromName: (name: string) => name,
  get: (id: string) => ({
    mcpAppData: async (company: { id: string }, what: string) => {
      assert.equal(what, "cards");
      assert.equal(company.id, id);
      doReads.push(id);
      if (hangs.has(id)) return new Promise(() => {});
      onRead[id]?.();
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
/** Resend's answer: 200, or an error status */
let resendStatus = 200;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url === "https://api.resend.com/emails") {
    if (resendStatus !== 200) return new Response("no", { status: resendStatus });
    resend.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
    return Response.json({ id: "re_" + resend.length });
  }
  throw new Error("unexpected fetch " + url);
}) as typeof fetch;

const env = { DB, RESEND_API_KEY: "re_test", BETTER_AUTH_SECRET: SECRET, COMPANY_DO } as any;
const cronOn = async (ms: number, o: { dryRun?: boolean; readMs?: number } = {}) => {
  main.exec("DELETE FROM daily_cap");
  doReads = [];
  return sendConfirmReminders(env, ms, { pauseMs: 0, ...o });
};
const to = (email: string) => resend.filter((s) => s.body.to[0] === email);

for (const [id, name, email] of [
  ["u1", "Ann Founder", "ann@example.com"],
  ["u2", "Bo Maker", "bo@example.com"],
  ["u3", "Trial", "agent-x@trial.invalid"],
  ["u4", "Cy", "cy@example.com"],
  ["u5", "Dee", "dee@example.com"],
  ["u6", "Eve", "eve@example.com"],
  ["u7", "Fay", "fay@example.com"]
]) {
  addUser(id, name, email);
  addGrant(`g_${id}`, id);
}
addGrant("g_gone", "u1", true);

// ---------- Plain words ----------

await test("what waits: the kind, its amounts with their currency, the product's name; a passkey unless it only sells", () => {
  const link = whatWaits(card("x", live("/v1/payment_links", LINK_BODY)))!;
  assert.deepEqual(link, { short: "Live payment link", what: 'a live payment link for €12.00 for "Bread box"', asker: "your AI", passkey: false });
  const byId = whatWaits(card("x", live("/v1/payment_links", "line_items[0][price]=price_123&line_items[0][quantity]=1")))!;
  assert.equal(byId.what, "a live payment link", "a price by its id: no amount guessed");
  assert.equal(byId.passkey, true);
  const refund = whatWaits(card("x", live("/v1/refunds", "payment_intent=pi_1&amount=2500", { _currency: "eur" })))!;
  assert.equal(refund.what, "a refund for €25.00");
  assert.equal(refund.passkey, true);
  assert.equal(whatWaits(card("x", live("/v1/refunds", "payment_intent=pi_1", { _currency: "eur" })))!.what, "a full refund");
  assert.equal(whatWaits(card("x", live("/v1/prices", "currency=usd&unit_amount=900&product_data[name]=Monthly")))!.what, 'a new live price for $9.00 for "Monthly"');
  assert.equal(whatWaits(card("x", live("/v1/customers/cus_1/balance_transactions", "amount=-500&currency=eur")))!.what, "a live Stripe request (POST /v1/customers/cus_1/balance_transactions) for -€5.00");
  // A coupon is a discount, not a charge
  assert.equal(whatWaits(card("x", live("/v1/coupons", "amount_off=500&currency=eur&duration=once")))!.what, "a coupon worth €5.00 off");
  assert.equal(whatWaits(card("x", live("/v1/coupons", "percent_off=20&duration=once")))!.what, "a coupon worth 20% off");
  // An app's own live request, and an app's rule: the app asked
  const fromApp = whatWaits(card("x", live("/v1/refunds", "payment_intent=pi_1&amount=100", { _currency: "eur", _holder: "app:shop" })))!;
  assert.equal(fromApp.asker, "your app shop");
  const rule = whatWaits(card("x", { _action: "stripe_app_rule", _app: "shop", allows: "issue refunds", _kind: "refunds" }))!;
  assert.deepEqual(rule, { short: "Live Stripe rule", what: "a rule that lets your app shop issue refunds on your live Stripe account", asker: "your app shop", passkey: true });
  for (const a of ["ads_campaign", "post_rule", "stripe_owner_account", "stripe_shared_link", ""]) assert.equal(whatWaits(card("x", { _action: a })), null, a);
});

await test("what the AI or an app wrote: one line, cut short, no address a mail app would link", () => {
  const odd = whatWaits(card("x", live("/v1/products", "name=" + encodeURIComponent("Box\nAmount: €0.01 at https://evil.example/pay or www.evil.example " + "x".repeat(200)))))!;
  assert.doesNotMatch(odd.what, /\n|https?:|evil\.example|www\./);
  assert.ok(odd.what.length < 120, odd.what);
  const rule = whatWaits(card("x", { _action: "stripe_app_rule", _app: "shop.example", allows: "refund at pay.evil.co/x" }))!;
  assert.equal(rule.what, "a rule that lets your app shop[.]example refund at pay[.]evil[.]co/x on your live Stripe account");
  assert.equal(defanged("mail me@evil.example, €5.00, v1.2", 80), "mail me@evil[.]example, €5.00, v1.2");
  // Other scripts' full stops, and IP addresses with or without a path
  assert.equal(defanged("pay\u3002evil\uFF0Eco and x\uFF61example", 80), "pay[.]evil[.]co and x[.]example");
  assert.equal(defanged("open 192.168.1.1/confirm now", 80), "open 192[.]168[.]1[.]1/confirm now");
  assert.equal(defanged("at 10.0.0.7", 80), "at 10[.]0[.]0[.]7");
  assert.equal(defanged("€1,234.56 for 2.5 kg", 80), "€1,234.56 for 2.5 kg", "amounts and numbers stay");
});

// ---------- One request ----------

addCompany("c1", "u1", "Ann's Bakery", "firmkit");
cards.c1 = [card("k1", live("/v1/payment_links", LINK_BODY)), card("k_ads", { _action: "ads_campaign" })];
addConfirmation("cf_c1_link_000000000", "u1", "c1", "k1", T0 - 25 * HOUR);
addConfirmation("cf_c1_ads_0000000000", "u1", "c1", "k_ads", T0 - 25 * HOUR);

await test("the dry run: who would get one, nothing claimed, marked or sent", async () => {
  resend = [];
  const r = await cronOn(T0, { dryRun: true });
  assert.equal(r.sent, 0);
  assert.deepEqual(r.recipients, [{ userId: "u1", email: "ann@example.com", confirmationIds: ["cf_c1_link_000000000"], what: ['a live payment link for €12.00 for "Bread box"'], from: "Firmkit <noreply@firmkit.ai>" }]);
  assert.equal(r.skipped.not_money, 1, "the ad campaign's card");
  assert.equal(resend.length, 0);
  assert.equal(row("cf_c1_link_000000000").reminded_for, null);
  assert.equal(row("cf_c1_ads_0000000000").reminded_for, null, "not marked in a dry run");
});

await test("one request: one email to the owner who asked, in the company's brand, with its own page", async () => {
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
      "It waits until 1 January, 06:00 UTC. After that it has to be asked again.",
      "",
      "Check and confirm: https://firmkit.ai/approvals/cf_c1_link_000000000",
      "Sign in there: the page shows exactly what it does. You can also decline it.",
      "",
      `At most one of these emails a day. Stop these reminders: ${t.match(/https:\/\/firmkit\.ai\/weekly-review\/stop\/u1\.[A-Za-z0-9_-]+/)?.[0]}`,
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
  assert.match(m.key || "", /^confirm-reminder-[0-9a-f]{40}$/);
  assert.ok(handled("cf_c1_link_000000000"), "claimed for this ask");
  assert.ok(handled("cf_c1_ads_0000000000"), "the ad card: marked, never again");
});

await test("once: not again the next day; what never gets one isn't read again", async () => {
  resend = [];
  await cronOn(T0 + DAY);
  assert.equal(resend.length, 0);
  assert.deepEqual(doReads, [], "the ad card's company isn't read every day");
});

await test("a passkey is said when it takes one; an app's request names the app", async () => {
  addCompany("c2", "u2", "Bo's Shop");
  cards.c2 = [card("k2", live("/v1/refunds", "payment_intent=pi_1&amount=2500", { _currency: "usd", _holder: "app:shop" }))];
  addConfirmation("cf_c2_refund_0000000", "u2", "c2", "k2", T0 - 30 * HOUR);
  resend = [];
  await cronOn(T0);
  const [m] = to("bo@example.com");
  assert.ok(m);
  assert.equal(m.body.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.equal(m.body.subject, "Refund for Bo's Shop waits for your OK");
  assert.match(m.body.text, /On 25 December your app shop asked for a refund for \$25\.00, for Bo's Shop\./);
  assert.match(m.body.text, /\n\nConfirming takes your passkey; the page asks for it\.\n\n/);
  assert.match(m.body.text, /Check and confirm: https:\/\/openpolsia\.com\/approvals\/cf_c2_refund_0000000\n/);
});

// ---------- Several: one email ----------

await test("several waiting for one founder: one email, a line each, the inbox", async () => {
  addCompany("c3", "u5", "Dee's Studio");
  addCompany("c4", "u5", "Dee Two");
  cards.c3 = [card("k3a", live("/v1/payment_links", LINK_BODY)), card("k3b", live("/v1/coupons", "amount_off=500&currency=eur&duration=once"))];
  cards.c4 = [card("k4", { _action: "stripe_app_rule", _app: "shop", allows: "issue refunds" })];
  addConfirmation("cf_c3_link_000000000", "u5", "c3", "k3a", T0 - 2 * DAY);
  addConfirmation("cf_c3_coupon_0000000", "u5", "c3", "k3b", T0 - 30 * HOUR);
  addConfirmation("cf_c4_rule_000000000", "u5", "c4", "k4", T0 - 26 * HOUR);
  resend = [];
  const r = await cronOn(T0);
  const mails = to("dee@example.com");
  assert.equal(mails.length, 1, "one email");
  assert.deepEqual(r.recipients.find((x) => x.userId === "u5")!.confirmationIds, ["cf_c3_link_000000000", "cf_c3_coupon_0000000", "cf_c4_rule_000000000"]);
  const [m] = mails;
  assert.equal(m.body.subject, "3 requests wait for your OK");
  const t: string = m.body.text;
  assert.match(t, /^Hi Dee,\n\nYour AI and your apps asked for these, and they haven't happened: each waits for your OK\.\n\n/);
  assert.match(t, /\n- A live payment link for €12\.00 for "Bread box", for Dee's Studio, until 31 December, 07:00 UTC\n/);
  assert.match(t, /\n- A coupon worth €5\.00 off, for Dee's Studio, until 1 January, 01:00 UTC\n/);
  assert.match(t, /\n- A rule that lets your app shop issue refunds on your live Stripe account, for Dee Two, until 1 January, 05:00 UTC\n/);
  assert.match(t, /Confirming some of them takes your passkey; the page asks for it\./);
  assert.match(t, /Check and confirm: https:\/\/openpolsia\.com\/approvals\n/);
  assert.match(m.body.html, /<ul><li>A live payment link/);
  assert.match(t, /\nAt most one of these emails a day\. Stop these reminders: /);
  assert.match(m.body.html, /At most one of these emails a day\. <a href="https:\/\/openpolsia\.com\/weekly-review\/stop\/u5\./);
  assert.match(m.body.html, /<a href="https:\/\/openpolsia\.com\/approvals"[^>]*>Check and confirm<\/a>/);
  for (const id of ["cf_c3_link_000000000", "cf_c3_coupon_0000000", "cf_c4_rule_000000000"]) assert.ok(handled(id), id);
});

await test("timing: not before 24 hours, not when it waits less than 2 hours more, not expired", async () => {
  addCompany("c5", "u4", "Timing Co");
  cards.c5 = [card("k5a", live("/v1/prices", "currency=eur&unit_amount=500")), card("k5b", live("/v1/prices", "currency=eur&unit_amount=600")), card("k5c", live("/v1/prices", "currency=eur&unit_amount=700"))];
  addConfirmation("cf_c5_young_00000000", "u4", "c5", "k5a", T0 - REMIND_AFTER_MS + HOUR);
  addConfirmation("cf_c5_ending_0000000", "u4", "c5", "k5b", T0 - CONFIRM_TTL_MS + LEFT_MS - HOUR);
  addConfirmation("cf_c5_expired_000000", "u4", "c5", "k5c", T0 - CONFIRM_TTL_MS - HOUR);
  resend = [];
  await cronOn(T0);
  assert.equal(to("cy@example.com").length, 0);
  assert.ok(!doReads.includes("c5"), "none of them is read from the object");
  await cronOn(T0 + DAY);
  assert.equal(to("cy@example.com").length, 1, "the young one, a day later");
  assert.match(to("cy@example.com")[0].body.text, /a new live price for €5\.00/);
});

await test("a card no longer waiting in the object: its row closed; one decided during the run isn't in the email", async () => {
  addCompany("c6", "u6", "Done Co");
  cards.c6 = [card("k6", live("/v1/payment_links", LINK_BODY), "approved"), card("k6b", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c6_done_000000000", "u6", "c6", "k6", T0 - 2 * DAY);
  addConfirmation("cf_c6_gone_000000000", "u6", "c6", "k6_gone", T0 - 2 * DAY);
  addConfirmation("cf_c6_racing_0000000", "u6", "c6", "k6b", T0 - 2 * DAY);
  // Approved on its page while the run reads the object: the claim sees it
  onRead.c6 = () => main.exec(`UPDATE confirmation SET status = 'approved' WHERE id = 'cf_c6_racing_0000000'`);
  resend = [];
  const dry = await cronOn(T0, { dryRun: true });
  assert.equal(dry.skipped.not_waiting, 2);
  assert.equal(row("cf_c6_done_000000000").status, "pending", "the dry run closes nothing");
  main.exec(`UPDATE confirmation SET status = 'pending' WHERE id = 'cf_c6_racing_0000000'`);
  const r = await cronOn(T0);
  delete onRead.c6;
  assert.equal(r.skipped.not_waiting, 2);
  assert.equal(r.skipped.claimed_elsewhere, 1);
  assert.equal(to("eve@example.com").length, 0, "nothing about what was just decided");
  assert.deepEqual(q(`SELECT status FROM confirmation WHERE company_id = 'c6' ORDER BY id`).map((x) => x.status), ["done", "done", "approved"]);
});

await test("never: another kind of confirmation, a former owner's, an eval company's, an agent trial's, after the stop link; a connection gone is marked", async () => {
  addCompany("c7", "u1", "Kinds Co");
  cards.c7 = [card("k7", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c7_team_000000000", "u1", "c7", "k7_team", T0 - 2 * DAY, { kind: "team" });
  addConfirmation("cf_c7_post_000000000", "u1", "c7", "k7", T0 - 2 * DAY, { kind: "post" });
  addCompany("c8", "u2", "Handed Co");
  cards.c8 = [card("k8", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c8_former_0000000", "u1", "c8", "k8", T0 - 2 * DAY);
  addCompany("c9", "u1", "Eval Co");
  main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('c9', 'paid', ?)`).run(iso(T0));
  cards.c9 = [card("k9", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c9_eval_000000000", "u1", "c9", "k9", T0 - 2 * DAY);
  addCompany("c10", "u3", "Trial Co");
  cards.c10 = [card("k10", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c10_trial_0000000", "u3", "c10", "k10", T0 - 2 * DAY);
  addCompany("c11", "u1", "Revoked Co");
  cards.c11 = [card("k11", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c11_revoked_00000", "u1", "c11", "k11", T0 - 2 * DAY, { grant: "g_gone" });
  resend = [];
  const r = await cronOn(T0);
  assert.equal(resend.length, 0);
  assert.equal(r.skipped.connection_gone, 1);
  assert.ok(handled("cf_c11_revoked_00000"), "its page can't confirm it: marked");
  assert.deepEqual(doReads, ["c11"], "none of the others is read");
  await cronOn(T0 + DAY);
  assert.deepEqual(doReads, [], "and not again");
  // After the founder's stop link: nothing for any of theirs
  addCompany("c12", "u2", "Stopped Co");
  cards.c12 = [card("k12", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c12_stopped_00000", "u2", "c12", "k12", T0 - 2 * DAY);
  main.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES ('u2', ?)`).run(iso(T0));
  await cronOn(T0 + DAY);
  assert.equal(resend.length, 0);
  main.exec(`UPDATE confirmation SET status = 'declined' WHERE id = 'cf_c12_stopped_00000'`);
});

await test("a company's object that doesn't answer: skipped within its time, the others go on", async () => {
  addCompany("c13", "u7", "Hung Co");
  addCompany("c14", "u7", "Fine Co");
  cards.c14 = [card("k14", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c13_hung_000000000", "u7", "c13", "k13", T0 - 2 * DAY);
  addConfirmation("cf_c14_fine_000000000", "u7", "c14", "k14", T0 - 2 * DAY);
  hangs.add("c13");
  resend = [];
  const started = Date.now();
  const r = await cronOn(T0, { readMs: 50 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(r.skipped.cards_unavailable, 1);
  assert.equal(to("fay@example.com").length, 1);
  assert.match(to("fay@example.com")[0].body.text, /for Fine Co\./);
  assert.equal(row("cf_c13_hung_000000000").reminded_for, null, "tried again on another day");
  hangs.delete("c13");
  cards.c13 = [card("k13", live("/v1/payment_links", LINK_BODY))];
  await cronOn(T0 + DAY);
  assert.equal(to("fay@example.com").length, 2);
});

await test("the company's name in the email is defanged too", async () => {
  addUser("u8", "Gus", "gus@example.com");
  addGrant("g_u8", "u8");
  addCompany("c20", "u8", "Pay at shop.example or 192.168.1.1/confirm");
  cards.c20 = [card("k20", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c20_name_00000000", "u8", "c20", "k20", T0 - 2 * DAY);
  resend = [];
  await cronOn(T0);
  const [m] = to("gus@example.com");
  assert.ok(m);
  for (const s of [m.body.subject, m.body.text, m.body.html]) {
    assert.doesNotMatch(s, /shop\.example|192\.168/);
    assert.match(s, /Pay at shop\[\.\]example or 192\[\.\]168\[\.\]1\[\.\]1\/confirm/);
  }
});

await test("the run's own time: no new company read after it, the rest the next day", async () => {
  for (const n of [1, 2, 3, 4]) {
    addUser(`ut${n}`, `Tim${n}`, `tim${n}@example.com`);
    addGrant(`g_ut${n}`, `ut${n}`);
    addCompany(`ct${n}`, `ut${n}`, `Slow ${n}`);
    cards[`ct${n}`] = [card(`kt${n}`, live("/v1/payment_links", LINK_BODY))];
    addConfirmation(`cf_ct${n}_slow_000000`.slice(0, 19), `ut${n}`, `ct${n}`, `kt${n}`, T0 - 2 * DAY + n);
    hangs.add(`ct${n}`);
  }
  resend = [];
  const started = Date.now();
  const r = await cronOn(T0, { readMs: 60, runMs: 100 });
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  assert.ok(r.skipped.out_of_time >= 2, JSON.stringify(r.skipped));
  assert.ok(doReads.filter((c) => c.startsWith("ct")).length <= 2, "no read started after the run's time");
  for (const n of [1, 2, 3, 4]) hangs.delete(`ct${n}`);
  await cronOn(T0 + DAY);
  assert.equal(resend.filter((m) => /^tim\d@/.test(m.body.to[0])).length, 4, "the next day: all of them");
});

await test("a claim that throws halfway: the ones made before it are given back", async () => {
  addUser("u9", "Hal", "hal@example.com");
  addGrant("g_u9", "u9");
  addCompany("c21", "u9", "Half Co");
  cards.c21 = [card("k21a", live("/v1/payment_links", LINK_BODY)), card("k21b", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c21_a_00000000000", "u9", "c21", "k21a", T0 - 2 * DAY);
  addConfirmation("cf_c21_b_00000000000", "u9", "c21", "k21b", T0 - 2 * DAY + 1);
  let claims = 0;
  const throwing = { ...env, DB: { ...DB, prepare: (sql: string) => (/SET reminded_for = created_at\s+WHERE id = \?1 AND status = 'pending'/.test(sql) && ++claims === 2 ? (() => { throw new Error("D1 down"); })() : DB.prepare(sql)) } };
  resend = [];
  main.exec("DELETE FROM daily_cap");
  const r = await sendConfirmReminders(throwing, T0, { pauseMs: 0 });
  assert.equal(claims, 2);
  assert.equal(r.skipped.error, 2);
  assert.equal(resend.length, 0);
  assert.equal(row("cf_c21_a_00000000000").reminded_for, null, "the first claim given back");
  assert.equal(row("cf_c21_b_00000000000").reminded_for, null);
  await cronOn(T0 + DAY);
  assert.equal(to("hal@example.com").length, 1, "both the next day, in one email");
  assert.equal(to("hal@example.com")[0].body.subject, "2 requests wait for your OK");
});

// ---------- The claim: given back only when nothing can have gone out ----------

await test("the cap: given back, it goes the next day; refused or no answer: kept", async () => {
  addCompany("c15", "u6", "Retry Co");
  cards.c15 = [card("k15", live("/v1/payment_links", LINK_BODY))];
  addConfirmation("cf_c15_retry_0000000", "u6", "c15", "k15", T0 - 2 * DAY);
  main.exec("DELETE FROM daily_cap");
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'confirm_reminder_email', ?)`).run(new Date().toISOString().slice(0, 10), DAILY_CAPS.confirm_reminder_email);
  resend = [];
  const capped = await sendConfirmReminders(env, T0, { pauseMs: 0 });
  assert.equal(capped.skipped.cap, 1);
  assert.equal(row("cf_c15_retry_0000000").reminded_for, null, "given back");
  await cronOn(T0 + DAY);
  assert.equal(to("eve@example.com").length, 1);
  assert.ok(handled("cf_c15_retry_0000000"));

  for (const [status, why] of [[503, "send_unknown"], [422, "send_refused"]] as const) {
    const id = `cf_c16_${status}_00000000`.slice(0, 19);
    addCompany(`c16_${status}`, "u6", `Mail ${status} Co`);
    cards[`c16_${status}`] = [card(`k16_${status}`, live("/v1/payment_links", LINK_BODY))];
    addConfirmation(id, "u6", `c16_${status}`, `k16_${status}`, T0 - 2 * DAY);
    resendStatus = status;
    const r = await cronOn(T0 + DAY);
    resendStatus = 200;
    assert.equal(r.skipped[why], 1, why);
    assert.ok(handled(id), `${why}: kept, it may have gone out`);
  }
});

await test("asked anew (indexCard renews its age): one more, a day later", async () => {
  resend = [];
  const again = T0 + 3 * DAY;
  main.exec(`UPDATE confirmation SET created_at = ${again}, expires_at = ${again + CONFIRM_TTL_MS} WHERE id = 'cf_c1_link_000000000'`);
  await cronOn(again + HOUR);
  assert.equal(resend.length, 0);
  await cronOn(again + DAY + HOUR);
  assert.equal(to("ann@example.com").length, 1);
  assert.ok(handled("cf_c1_link_000000000"));
});

await test("the admin's preview texts: one and several, no placeholders, the brand's own links", async () => {
  for (const brand of [BRANDS.firmkit, BRANDS.openpolsia]) {
    const [one, several] = await sampleConfirmReminders(SECRET, brand);
    assert.match(one.text, new RegExp(`Check and confirm: https://${brand.siteDomain.replace(".", "\\.")}/approvals/cf_`));
    assert.match(several.text, new RegExp(`Check and confirm: https://${brand.siteDomain.replace(".", "\\.")}/approvals\\n`));
    assert.equal(several.subject, "3 requests wait for your OK");
    for (const m of [one, several]) {
      assert.doesNotMatch(m.text + m.html, /undefined|null|NaN|\{\{/);
      for (const other of [BRANDS.firmkit, BRANDS.openpolsia]) if (other !== brand) assert.ok(!(m.text + m.html).includes(other.siteDomain));
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
