// Checks for the reminder to finish live Stripe onboarding
// (src/capabilities/payments/stripe-onboarding-reminder.ts): node
// scripts/check.mjs stripe (also payments-reminder). D1 on Node's SQLite,
// Stripe and Resend faked (no network).
// - What Stripe still needs, in plain words: never a raw field name.
// - When: 48 hours after the start, then 7 days (at least 5 days after the
//   first), never a third; not before 48 hours; the client's start is the
//   latest link we emailed them.
// - Stripe read live first: submitted details or charges on (the row still
//   says not) stop it; an account Stripe can't find or rejected is skipped.
// - Who: the founder, or the client the account is being set up for (a new
//   /payments-setup link, the one before revoked once it went out); nobody
//   when the account was made for a client whose setup was dropped; never
//   eval or paused companies or agent-trial accounts.
// - The text: the company's brand (sender, links, name), no unfilled
//   placeholders, the stop link behind link text in the HTML,
//   List-Unsubscribe one-click; the founder's link is the sign-in route
//   that makes a fresh Stripe link, never Stripe's own.
// - The stop link: GET and POST stop that account's reminders; a wrong or
//   cut signature doesn't.
// - A failed send or the platform cap gives the claim back (and drops the
//   client's new link); the dry run claims, mints and sends nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  REMINDER_STOP_PATH,
  REMINDERS_MAX,
  dueInWords,
  handleOnboardingReminderStop,
  labelOf,
  reminderDue,
  reminderStopUrl,
  sampleReminders,
  sendOnboardingReminders
} from "../src/capabilities/payments/stripe-onboarding-reminder";
import { BRANDS } from "../src/platform/brand";
import { DAILY_CAPS } from "../src/platform/caps";
import { sha256Hex } from "../src/platform/encode";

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
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, created_at TEXT, active INTEGER, description TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE domain_registration (id TEXT PRIMARY KEY);
`);
main.exec(readFileSync(join(ROOT, "migrations/0047_brand.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0013_daily_caps.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0027_stripe_connect.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0073_client_name.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0092_stripe_onboarding_reminder.sql"), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));

const SECRET = "test-better-auth-secret-0123456789abcdef";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-09T07:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function addUser(id: string, name: string, email: string) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, iso(T0), iso(T0));
}
function addCompany(id: string, userId: string, name: string, o: { active?: number | null; brand?: string | null } = {}) {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at, active, brand) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, userId, name, id, iso(T0 - 30 * DAY), o.active ?? null, o.brand ?? null);
}
function addAccount(companyId: string, accountId: string, created: number, o: { createdFor?: string; sentTo?: string; sentToName?: string; invitedBy?: string } = {}) {
  main
    .prepare(
      `INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, requirements_due, created_at, updated_at, created_for_email, onboarding_for_email, onboarding_for_name, onboarding_invited_by)
       VALUES (?, 'live', ?, 0, 0, 0, '[]', ?, ?, ?, ?, ?, ?)`
    )
    .run(companyId, accountId, iso(created), iso(created), o.createdFor ?? null, o.sentTo ?? null, o.sentToName ?? null, o.invitedBy ?? null);
}

// ---------- Stripe and Resend, faked ----------

const DUE = ["business_profile.mcc", "business_type", "external_account", "representative.first_name", "representative.last_name", "representative.dob.day", "representative.address.city", "representative.phone", "tos_acceptance.date", "tos_acceptance.ip"];
/** Stripe's live answer per account (missing: 404) */
const stripe: Record<string, any> = {};
let stripeReads: string[] = [];
interface Sent {
  key: string | null;
  body: any;
}
let resend: Sent[] = [];
let resendFails = false;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url.startsWith("https://api.stripe.com/v1/accounts/")) {
    const id = url.slice("https://api.stripe.com/v1/accounts/".length).split("?")[0];
    stripeReads.push(id);
    const a = stripe[id];
    return a ? Response.json({ id, ...a }) : Response.json({ error: { message: "No such account" } }, { status: 404 });
  }
  if (url === "https://api.resend.com/emails") {
    if (resendFails) return new Response("down", { status: 503 });
    resend.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
    return Response.json({ id: "re_" + resend.length });
  }
  throw new Error("unexpected fetch " + url);
}) as typeof fetch;

const env = { DB, RESEND_API_KEY: "re_test", BETTER_AUTH_SECRET: SECRET, STRIPE_CONNECT_LIVE_KEY: "rk_live_test" } as any;
const cronOn = async (ms: number, o: { dryRun?: boolean } = {}) => {
  main.exec("DELETE FROM daily_cap");
  return sendOnboardingReminders(env, ms, { pauseMs: 0, ...o });
};
const unfinished = (due = DUE) => ({ charges_enabled: false, details_submitted: false, requirements: { currently_due: due, disabled_reason: "requirements.past_due" } });
const to = (email: string) => resend.filter((s) => s.body.to[0] === email);
const reminderRow = (acct: string) => q(`SELECT * FROM stripe_onboarding_reminder WHERE account_id = ?`, acct)[0];

addUser("u1", "Ann Founder", "ann@example.com");
addUser("u2", "Bo Maker", "bo@example.com");
addUser("u3", "Cy", "cy@example.com");
addUser("u4", "Trial", "agent-x@trial.invalid");

// ---------- Plain words ----------

await test("what Stripe needs: plain words, never a field name", () => {
  const line = dueInWords(DUE)!;
  assert.equal(line, "Stripe still needs: your name, date of birth, address, phone number, the type of business, what the business sells, a bank account for payouts and your OK on Stripe's terms.");
  assert.doesNotMatch(line, /[a-z]_[a-z]|\.[a-z]/, "no raw field names");
  assert.equal(dueInWords([]), null);
  assert.equal(labelOf("individual.ssn_last_4"), "ID number");
  assert.equal(labelOf("person_1AbC.verification.document"), "a photo of your ID");
  assert.equal(labelOf("company.tax_id"), "the company's details");
  assert.equal(labelOf("something.new"), "a few other details");
  assert.equal(dueInWords(["external_account"]), "Stripe still needs: a bank account for payouts.");
});

await test("timing: 48 hours, then 7 days, at least 5 days apart, at most 2", () => {
  const s = T0;
  assert.equal(reminderDue({ startedAt: s, sent: 0, lastSentAt: null }, s + 47 * HOUR), 0);
  assert.equal(reminderDue({ startedAt: s, sent: 0, lastSentAt: null }, s + 49 * HOUR), 1);
  assert.equal(reminderDue({ startedAt: s, sent: 1, lastSentAt: s + 49 * HOUR }, s + 6 * DAY), 0);
  assert.equal(reminderDue({ startedAt: s, sent: 1, lastSentAt: s + 49 * HOUR }, s + 7 * DAY + HOUR), 2);
  // Stuck for long already: the first now, the second not the next day
  assert.equal(reminderDue({ startedAt: s, sent: 0, lastSentAt: null }, s + 8 * DAY), 1);
  assert.equal(reminderDue({ startedAt: s, sent: 1, lastSentAt: s + 8 * DAY }, s + 9 * DAY), 0);
  assert.equal(reminderDue({ startedAt: s, sent: 1, lastSentAt: s + 8 * DAY }, s + 13 * DAY), 2);
  assert.equal(reminderDue({ startedAt: s, sent: REMINDERS_MAX, lastSentAt: s }, s + 30 * DAY), 0);
});

// ---------- The founder ----------

addCompany("c1", "u1", "Ann's Bakery", { brand: "firmkit" });
addAccount("c1", "acct_c1", T0 - 3 * DAY);
stripe.acct_c1 = unfinished();

await test("the dry run: who would get one, nothing claimed or sent", async () => {
  resend = [];
  const r = await cronOn(T0, { dryRun: true });
  assert.equal(r.sent, 0);
  assert.deepEqual(r.recipients.map((x) => [x.companyId, x.to, x.n, x.from]), [["c1", "founder", 1, "Firmkit <noreply@firmkit.cc>"]]);
  assert.equal(resend.length, 0);
  assert.equal(reminderRow("acct_c1"), undefined);
});

await test("the founder: one reminder 48 hours on, in the company's brand", async () => {
  resend = [];
  const r = await cronOn(T0);
  assert.equal(r.sent, 1);
  const [m] = to("ann@example.com");
  assert.ok(m, "sent to the owner");
  assert.equal(m.body.from, "Firmkit <noreply@firmkit.cc>");
  assert.equal(m.body.subject, "Finish setting up payments for Ann's Bakery");
  const t: string = m.body.text;
  assert.match(t, /^Hi Ann,/);
  assert.match(t, /You started setting up payments for Ann's Bakery with Stripe on 6 December, but it isn't finished yet/);
  assert.match(t, /Stripe still needs: your name, date of birth/);
  assert.match(t, /Finish setting up payments: https:\/\/firmkit\.cc\/api\/company\/c1\/stripe\/onboard\n/);
  assert.match(t, /Reminder 1 of 2\. Stop these reminders: https:\/\/firmkit\.cc\/payments-reminder\/stop\/acct_c1\./);
  assert.match(t, /\n\nFirmkit$/);
  for (const s of [t, m.body.html]) {
    assert.doesNotMatch(s, /OpenPolsia|undefined|null|NaN|\{\{|\$\{/);
    assert.doesNotMatch(s, /external_account|tos_acceptance|representative\.|stripe\.com/);
  }
  assert.match(m.body.html, /<a href="https:\/\/firmkit\.cc\/payments-reminder\/stop\/acct_c1\.[^"]+"[^>]*>Stop these reminders<\/a>/);
  assert.match(m.body.html, /<a href="https:\/\/firmkit\.cc\/api\/company\/c1\/stripe\/onboard">Finish setting up payments<\/a>/);
  assert.match(m.body.headers["List-Unsubscribe"], /^<https:\/\/firmkit\.cc\/payments-reminder\/stop\/acct_c1\./);
  assert.equal(m.body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal(m.key, "stripe-onboarding-reminder-acct_c1-1-2026-12-09");
  assert.equal(reminderRow("acct_c1").sent, 1);
});

await test("not again the next day; the second at 7 days; never a third", async () => {
  resend = [];
  await cronOn(T0 + DAY);
  assert.equal(resend.length, 0);
  await cronOn(T0 + 3 * DAY); // 6 days after the start
  assert.equal(resend.length, 0);
  await cronOn(T0 + 5 * DAY); // 8 days after the start, 5 after the first
  assert.equal(to("ann@example.com").length, 1);
  assert.match(to("ann@example.com")[0].body.text, /Reminder 2 of 2\./);
  await cronOn(T0 + 12 * DAY);
  await cronOn(T0 + 20 * DAY);
  assert.equal(resend.length, 1);
  assert.equal(reminderRow("acct_c1").sent, 2);
});

await test("not before 48 hours", async () => {
  addCompany("c2", "u3", "Cy Shop");
  addAccount("c2", "acct_c2", T0 - 47 * HOUR);
  stripe.acct_c2 = unfinished();
  resend = [];
  stripeReads = [];
  await cronOn(T0);
  assert.equal(resend.length, 0);
  assert.equal(stripeReads.length, 0, "Stripe isn't asked about an account not due");
});

await test("Stripe read live: submitted details or charges on stop it, the row updated", async () => {
  stripe.acct_c2 = { charges_enabled: false, details_submitted: true, requirements: { currently_due: [] } };
  resend = [];
  const r = await cronOn(T0 + DAY);
  assert.equal(resend.length, 0);
  assert.equal(r.skipped.finished, 1);
  assert.equal(q(`SELECT details_submitted FROM stripe_account WHERE account_id = 'acct_c2'`)[0].details_submitted, 1);
  await cronOn(T0 + 2 * DAY);
  assert.equal(resend.length, 0, "the updated row is no longer a candidate");

  addCompany("c3", "u3", "Cy Two");
  addAccount("c3", "acct_c3", T0 - 3 * DAY);
  stripe.acct_c3 = { charges_enabled: true, details_submitted: false, requirements: { currently_due: [] } };
  await cronOn(T0);
  assert.equal(resend.length, 0);
});

await test("gone or rejected at Stripe: skipped", async () => {
  addCompany("c4", "u3", "Cy Three");
  addAccount("c4", "acct_c4", T0 - 3 * DAY); // no Stripe answer: 404
  addCompany("c5", "u3", "Cy Four");
  addAccount("c5", "acct_c5", T0 - 3 * DAY);
  stripe.acct_c5 = { charges_enabled: false, details_submitted: false, requirements: { currently_due: [], disabled_reason: "rejected.other" } };
  resend = [];
  const r = await cronOn(T0);
  assert.equal(resend.length, 0);
  assert.equal(r.skipped.gone_at_stripe, 1);
  assert.equal(r.skipped.rejected, 1);
  assert.equal(reminderRow("acct_c4"), undefined);
});

await test("never eval, paused or agent-trial companies", async () => {
  addCompany("c6", "u3", "Eval Co");
  main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('c6', 'paid', ?)`).run(iso(T0));
  addAccount("c6", "acct_c6", T0 - 3 * DAY);
  addCompany("c7", "u3", "Paused Co", { active: 0 });
  addAccount("c7", "acct_c7", T0 - 3 * DAY);
  addCompany("c8", "u4", "Trial Co");
  addAccount("c8", "acct_c8", T0 - 3 * DAY);
  for (const a of ["acct_c6", "acct_c7", "acct_c8"]) stripe[a] = unfinished();
  resend = [];
  stripeReads = [];
  await cronOn(T0);
  assert.equal(resend.length, 0);
  assert.deepEqual(stripeReads.filter((a) => a === "acct_c6" || a === "acct_c7"), []);
  // Pricing v3: company.active = 0 is an old slot flag, nothing is paused
  main.exec("DELETE FROM daily_cap");
  stripeReads = [];
  await sendOnboardingReminders({ ...env, PRICING_V3_FROM: "2020-01-01T00:00:00Z" }, T0, { pauseMs: 0 });
  assert.ok(stripeReads.includes("acct_c7"), "v3: the company with active = 0 is read at Stripe");
  assert.ok(!stripeReads.includes("acct_c6"), "v3: eval still not");
  assert.equal(resend.filter((s) => /Paused Co/.test(JSON.stringify(s.body))).length, 1, "v3: its reminder goes out");
  main.exec(`UPDATE stripe_onboarding_reminder SET stopped_at = '${iso(T0)}' WHERE account_id = 'acct_c7'`);
});

// ---------- The client (setupPayments for) ----------

const linkHash = (token: string) => sha256Hex("payments-setup:" + token);
let oldHash = "";

await test("the client: a new setup link to them, the one before revoked", async () => {
  addCompany("c9", "u2", "Dee's Studio");
  addAccount("c9", "acct_c9", T0 - 5 * DAY, { createdFor: "dee@example.com", sentTo: "dee@example.com", sentToName: "Dee Client", invitedBy: "u2" });
  stripe.acct_c9 = unfinished(["external_account", "individual.dob.day"]);
  oldHash = await linkHash("opps_old");
  // The owner sent the link again yesterday: 48 hours from then
  main.prepare(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) VALUES (?, 'c9', 'dee@example.com', ?, ?)`).run(oldHash, iso(T0 - DAY), T0 + 29 * DAY);
  resend = [];
  await cronOn(T0);
  assert.equal(to("dee@example.com").length, 0, "not 48 hours since the latest link");
  await cronOn(T0 + DAY + HOUR);
  const [m] = to("dee@example.com");
  assert.ok(m);
  assert.equal(m.body.from, "OpenPolsia <noreply@openpolsia.com>");
  const t: string = m.body.text;
  assert.match(t, /^Hi Dee,/);
  assert.match(t, /Bo Maker asked you on 8 December to set up payments for Dee's Studio with Stripe, in your name\./);
  assert.match(t, /Stripe still needs: date of birth and a bank account for payouts\./);
  assert.match(t, /Bo Maker doesn't see your details/);
  const token = t.match(/Continue with Stripe: https:\/\/openpolsia\.com\/payments-setup\/(opps_[A-Za-z0-9_-]{43})\n/)?.[1];
  assert.ok(token, "a /payments-setup link");
  const links = q(`SELECT token_hash, revoked_at FROM stripe_setup_link WHERE company_id = 'c9' ORDER BY created_at`);
  assert.equal(links.length, 2);
  const before = links.find((l) => l.token_hash === oldHash);
  const fresh = links.find((l) => l.token_hash !== oldHash);
  assert.notEqual(before.revoked_at, null, "the one before is revoked");
  assert.equal(fresh.token_hash, await linkHash(token!), "the emailed link is the stored one");
  assert.equal(fresh.revoked_at, null);
  assert.equal(to("bo@example.com").length, 0, "not to the maker");
});

await test("the client's second: 7 days from the same start, the same date in the text, only their older links revoked", async () => {
  // Meanwhile the owner sent a link to someone else at this company: it stays
  const otherHash = await linkHash("opps_other");
  main.prepare(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) VALUES (?, 'c9', 'other@example.com', ?, ?)`).run(otherHash, iso(T0 + 2 * DAY), T0 + 32 * DAY);
  resend = [];
  await cronOn(T0 + 5 * DAY); // 6 days after the start
  assert.equal(to("dee@example.com").length, 0);
  await cronOn(T0 + 6 * DAY + 2 * HOUR); // 7 days after the start (8 Dec), 5 after the first
  const [m] = to("dee@example.com");
  assert.ok(m, "the second at 7 days, not 7 days after the first");
  assert.match(m.body.text, /asked you on 8 December/);
  assert.match(m.body.text, /Reminder 2 of 2\./);
  assert.equal(reminderRow("acct_c9").started_at, iso(T0 - DAY));
  assert.equal(q(`SELECT revoked_at FROM stripe_setup_link WHERE token_hash = ?`, otherHash)[0].revoked_at, null, "another address's link isn't touched");
  assert.equal(q(`SELECT COUNT(*) AS n FROM stripe_setup_link WHERE company_id = 'c9' AND email = 'dee@example.com' AND revoked_at IS NULL`)[0].n, 1);
});

await test("an account made for a client whose setup was dropped: nobody to send to", async () => {
  addCompany("c10", "u3", "Dropped Co");
  addAccount("c10", "acct_c10", T0 - 3 * DAY, { createdFor: "eve@example.com" });
  stripe.acct_c10 = unfinished();
  resend = [];
  stripeReads = [];
  await cronOn(T0);
  assert.equal(resend.length, 0);
  // Left out by the query (never taking a place of the batch): not read at Stripe
  assert.ok(!stripeReads.includes("acct_c10"));
  assert.ok(!stripeReads.includes("acct_c8"), "nor the agent-trial founder's");
});

// ---------- Failures give the claim back ----------

await test("a failed send or the cap: the claim given back, both links still work", async () => {
  addCompany("c11", "u2", "Fay Co");
  addAccount("c11", "acct_c11", T0 - 3 * DAY, { createdFor: "fay@example.com", sentTo: "fay@example.com", invitedBy: "u2" });
  stripe.acct_c11 = unfinished();
  const h = await linkHash("opps_fay");
  main.prepare(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) VALUES (?, 'c11', 'fay@example.com', ?, ?)`).run(h, iso(T0 - 3 * DAY), T0 + 27 * DAY);
  resend = [];
  resendFails = true;
  await cronOn(T0);
  resendFails = false;
  assert.equal(reminderRow("acct_c11").sent, 0);
  // Resend may have delivered it all the same: neither link is revoked
  assert.deepEqual(q(`SELECT revoked_at FROM stripe_setup_link WHERE company_id = 'c11'`).map((l) => l.revoked_at), [null, null]);
  // The platform cap reached: nothing goes out, nothing counted
  main.exec("DELETE FROM daily_cap");
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'payment_onboarding_email', ?)`).run(new Date().toISOString().slice(0, 10), DAILY_CAPS.payment_onboarding_email);
  const r = await sendOnboardingReminders(env, T0, { pauseMs: 0 });
  assert.equal(r.sent, 0);
  assert.ok(r.skipped.cap >= 1);
  assert.equal(reminderRow("acct_c11").sent, 0);
  // The next day it goes
  await cronOn(T0 + DAY);
  assert.equal(to("fay@example.com").length, 1);
  assert.equal(reminderRow("acct_c11").sent, 1);
});

// ---------- The stop link ----------

await test("the stop link: GET or POST stops that account's reminders; a wrong one doesn't", async () => {
  addCompany("c12", "u3", "Gil Co");
  addAccount("c12", "acct_c12", T0 - 3 * DAY);
  stripe.acct_c12 = unfinished();
  const good = await reminderStopUrl(SECRET, "acct_c12", BRANDS.openpolsia);
  const bad = good.slice(0, -3) + "xyz";
  const other = (await reminderStopUrl(SECRET, "acct_c1", BRANDS.openpolsia)).replace("acct_c1", "acct_c12");
  for (const u of [bad, other, good.slice(0, good.lastIndexOf(".")), `https://openpolsia.com${REMINDER_STOP_PATH}`]) {
    const res = await handleOnboardingReminderStop(new Request(u), env, new URL(u));
    assert.equal(res.status, 404, u);
  }
  assert.equal(reminderRow("acct_c12"), undefined);
  const res = await handleOnboardingReminderStop(new Request(good, { method: "POST" }), env, new URL(good));
  assert.equal(res.status, 200);
  assert.ok(reminderRow("acct_c12").stopped_at);
  resend = [];
  await cronOn(T0);
  assert.equal(to("cy@example.com").filter((m) => /Gil Co/.test(m.body.subject)).length, 0);
  // GET works too, and twice is fine
  const g = await handleOnboardingReminderStop(new Request(good), env, new URL(good));
  assert.equal(g.status, 200);
});

await test("the admin's preview texts: both kinds, no placeholders", async () => {
  const [f, c] = await sampleReminders(SECRET, BRANDS.firmkit);
  assert.match(f.text, /Finish setting up payments: https:\/\/firmkit\.cc\//);
  assert.match(c.text, /Continue with Stripe: https:\/\/firmkit\.cc\/payments-setup\//);
  for (const m of [f, c]) assert.doesNotMatch(m.text + m.html, /OpenPolsia|undefined|null|\{\{/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
