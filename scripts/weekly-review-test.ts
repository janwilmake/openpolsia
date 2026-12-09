// Checks for the weekly review (src/platform/weekly-review.ts): node scripts/check.mjs
// weekly-review. D1 on Node's SQLite, Resend faked (no network).
// - Detection: set up while a weekly update reached the founder in the
//   last 8 days (sendWeeklyUpdate, or an older routine's sendMail to the
//   founder with the subject "Weekly update: ..."), not before, not after.
// - sendWeeklyUpdate: to the company owner's own address only (never an
//   argument), from the brand's noreply address, the model's text as
//   written plus our footer, at most 3 a day, a failed send not counted.
// - The reminders: the first a day after the company was made, then one a
//   week, at most 4; they stop once a weekly update arrives and start again
//   (from 0) when it stops for 8 days; one a day per founder; never to a
//   founder who unsubscribed, paused, eval or long-unused companies; a
//   failed send gives its place back. The text: no unfilled placeholders,
//   the setup sentence, the docs link, the stop link behind link text in the
//   HTML, List-Unsubscribe with one-click POST; in the company's brand.
// - The stop link: GET and POST stop the reminders; a wrong signature, a
//   link for another founder or a cut link doesn't.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqlShim } from "./app-fakes";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { mailTools } from "../src/mcp/tools/mail";
import {
  FRESH_DAYS,
  NUDGE_MAX,
  NUDGE_LIFETIME_MAX,
  SETUP_PHRASE,
  STOP_PATH,
  UPDATES_PER_DAY,
  handleWeeklyReviewStop,
  isWeeklyUpdateMail,
  agentsUrl,
  connectEmail,
  connectUrl,
  docsUrl,
  nudgeEmail,
  recordWeeklyUpdate,
  sendWeeklyNudges,
  stopUrl,
  weeklyReviewState,
  weeklyUpdateTool
} from "../src/platform/weekly-review";
import { BRANDS } from "../src/platform/brand";
import type { ToolContext } from "../src/mcp/tools/context";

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
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, method TEXT, created_at TEXT, active INTEGER, activated_at TEXT, last_used_at TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT NOT NULL, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
`);
main.exec(readFileSync(join(ROOT, "migrations/0047_brand.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0013_daily_caps.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0052_weekly_review.sql"), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));

const SECRET = "test-better-auth-secret-0123456789abcdef";
const DAY = 86400_000;
const T0 = Date.parse("2026-12-07T07:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function addUser(id: string, name: string, email: string, brand: string | null = null) {
  const t = iso(T0);
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 1, ?, ?, ?)`).run(id, name, email, t, t, brand);
}
function addCompany(id: string, userId: string, name: string, o: { created: number; used?: number | null; active?: number | null; brand?: string | null }) {
  main
    .prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, last_used_at, brand) VALUES (?, ?, ?, ?, 'describe', ?, ?, ?, ?)`)
    .run(id, userId, name, id, iso(o.created), o.active ?? null, o.used == null ? null : iso(o.used), o.brand ?? null);
}

// ---------- Resend, faked ----------

interface Sent {
  key: string | null;
  body: any;
}
let resend: Sent[] = [];
let resendFails = false;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url !== "https://api.resend.com/emails") throw new Error("unexpected fetch " + url);
  if (resendFails) return new Response("down", { status: 503 });
  const headers = new Headers(init.headers);
  resend.push({ key: headers.get("idempotency-key"), body: JSON.parse(init.body) });
  return Response.json({ id: "re_" + resend.length });
}) as typeof fetch;

const env = { DB, RESEND_API_KEY: "re_test", BETTER_AUTH_SECRET: SECRET } as any;
/** The cron on a given day; the daily counters are per real UTC day, so
 *  each simulated day starts with fresh ones */
const cronOn = async (ms: number) => {
  main.exec("DELETE FROM daily_cap");
  return sendWeeklyNudges(env, ms, { pauseMs: 0 });
};
const nudgesTo = (email: string) => resend.filter((s) => s.body.to[0] === email && /weekly review/i.test(s.body.subject));
const row = (id: string) => q(`SELECT * FROM weekly_review WHERE company_id = ?`, id)[0];

addUser("u1", "Ann Founder", "ann@example.com");
addUser("u2", "Bo", "bo@example.com", "firmkit");
addUser("u3", "Cy", "cy@example.com");
addUser("u4", "", "dee@example.com");
const grant = (id: string, user: string, clientId: string, name: string, revoked: string | null = null) =>
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, revoked_at) VALUES (?, ?, 'x', 'mcp', ?, ?, ?, ?)`).run(id, user, clientId, name, iso(T0), revoked);
// These founders connected Claude (the weekly review's reminders); the
// connect-first ones below have no connection
for (const u of ["u1", "u2", "u3", "u4"]) grant("claude-" + u, u, "claude-client", "Claude");

// ---------- Detection ----------

await test("detection: not set up without a weekly update, set up for 8 days after one, then not any more", async () => {
  addCompany("d1", "u4", "Det", { created: T0 - 30 * DAY, used: T0 });
  assert.deepEqual(await weeklyReviewState(DB, "d1", T0), { setUp: false, lastUpdateAt: null, updates: 0, nudges: 0 });
  await recordWeeklyUpdate(DB, "d1", T0);
  assert.equal((await weeklyReviewState(DB, "d1", T0 + DAY))!.setUp, true);
  assert.equal((await weeklyReviewState(DB, "d1", T0 + (FRESH_DAYS - 0.01) * DAY))!.setUp, true);
  assert.equal((await weeklyReviewState(DB, "d1", T0 + (FRESH_DAYS + 0.01) * DAY))!.setUp, false, "a run missed for over a week");
  await recordWeeklyUpdate(DB, "d1", T0 + 7 * DAY);
  const s = (await weeklyReviewState(DB, "d1", T0 + 10 * DAY))!;
  assert.equal(s.setUp, true);
  assert.equal(s.updates, 2);
  // Unreadable (no table): null, never "not set up"
  const empty = d1(new DatabaseSync(":memory:"));
  assert.equal(await weeklyReviewState(empty, "d1"), null);
});

await test("detection: an older routine's sendMail to the founder with the weekly update's subject counts; to anyone else, or another subject, doesn't", async () => {
  assert.equal(isWeeklyUpdateMail("ann@example.com", "Weekly update: Acme", "Ann@Example.com"), true);
  assert.equal(isWeeklyUpdateMail("Ann <ann@example.com>", "weekly update: Acme", "ann@example.com"), true);
  assert.equal(isWeeklyUpdateMail("bob@example.com", "Weekly update: Acme", "ann@example.com"), false, "a customer");
  assert.equal(isWeeklyUpdateMail("ann@example.com", "Your order", "ann@example.com"), false);
  assert.equal(isWeeklyUpdateMail("ann@example.com", "Weekly update: Acme", ""), false, "no founder address known");
  // Through the sendMail tool (MCP), dry run as in eval companies
  addCompany("m1", "u4", "Mailer", { created: T0, used: T0 });
  const co = new DatabaseSync(":memory:");
  const sql = sqlShim(co);
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  co.exec("CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, created_at TEXT NOT NULL, reply_to TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, origin TEXT)");
  const ctx = { sql, db: DB, companyId: "m1", companySlug: "m1", companyName: "Mailer", resendApiKey: "", mailDryRun: true, userEmail: "dee@example.com", mcp: { grantId: "g", origin: "https://openpolsia.com" } } as ToolContext;
  const send = mailTools(ctx).sendMail as any;
  await send.execute({ to: "customer@example.com", subject: "Weekly update: Mailer", body: "x" });
  assert.equal(row("m1"), undefined, "to a customer: not the weekly review");
  await send.execute({ to: "dee@example.com", subject: "Weekly update: Mailer", body: "Tried X, result Y." });
  assert.equal(row("m1").updates, 1);
  assert.equal((await weeklyReviewState(DB, "m1"))!.setUp, true);
});

// ---------- sendWeeklyUpdate ----------

function updateCtx(companyId: string, name: string, over: Partial<ToolContext> = {}): ToolContext {
  return { sql: { exec: () => [] }, db: DB, companyId, companySlug: companyId, companyName: name, resendApiKey: "re_test", mcp: { grantId: "g", origin: "https://openpolsia.com" }, ...over } as ToolContext;
}

await test("sendWeeklyUpdate: to the owner's own address only, from the noreply address as OpenPolsia, the text as written plus the footer; recorded; at most 3 a day", async () => {
  addCompany("w1", "u1", "Acme", { created: T0, used: T0 });
  resend = [];
  const t = weeklyUpdateTool(updateCtx("w1", "Acme")) as any;
  const text = "Tried a post on r/smallbusiness, result 40 visitors.\nYou have 2 things waiting for you.\nhttps://acme.openpolsia.app";
  const out = await t.execute({ text, to: "evil@example.com" });
  assert.deepEqual(out, { sent: true, to: "ann@example.com", subject: "Weekly update: Acme" });
  assert.equal(resend.length, 1);
  const b = resend[0].body;
  assert.deepEqual(b.to, ["ann@example.com"], "the owner only");
  assert.equal(b.cc, undefined);
  assert.equal(b.bcc, undefined);
  assert.equal(b.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.equal(b.subject, "Weekly update: Acme");
  assert.ok(b.text.startsWith(text + "\n\n--\n"), b.text);
  assert.match(b.text, /a Claude scheduled task on your account\. Change or pause it at claude\.ai\/code\/routines\. OpenPolsia\n$/);
  assert.match(String(resend[0].key), /^weekly-update-w1-[0-9a-f]{24}$/);
  assert.equal(row("w1").updates, 1);
  assert.equal((await weeklyReviewState(DB, "w1"))!.setUp, true);
  // The schema has no recipient at all
  assert.deepEqual(Object.keys((t.inputSchema as any).shape ?? {}), ["text"]);
  // 3 a day
  for (let i = 2; i <= UPDATES_PER_DAY; i++) assert.equal((await t.execute({ text: text + " " + i })).sent, true);
  const over = await t.execute({ text: text + " again" });
  assert.match(over.error, /3 weekly updates went to the founder today/);
  assert.equal(resend.length, UPDATES_PER_DAY);
  main.exec("DELETE FROM daily_cap");
});

await test("sendWeeklyUpdate: a Firmkit company's update comes from Firmkit, the model's text untouched (no brand rewrite of what it wrote)", async () => {
  addCompany("w2", "u2", "Boxes", { created: T0, used: T0, brand: "firmkit" });
  resend = [];
  const text = "Tried OpenPolsia's grow skill. Site: https://boxes.openpolsia.app";
  assert.equal((await (weeklyUpdateTool(updateCtx("w2", "Boxes")) as any).execute({ text })).sent, true);
  const b = resend[0].body;
  assert.equal(b.from, "Firmkit <noreply@firmkit.cc>");
  assert.deepEqual(b.to, ["bo@example.com"]);
  assert.ok(b.text.startsWith(text), "as written");
  assert.match(b.text, /Firmkit\n$/);
});

await test("sendWeeklyUpdate: an update that names a domain bought here less than a day ago is refused (Spamhaus ZRD: Spam); without it, or a day later, it goes", async () => {
  main.exec(readFileSync(join(ROOT, "migrations/0065_domain_sales.sql"), "utf8"));
  addCompany("w5", "u1", "Fresh", { created: T0, used: T0 });
  const regAt = new Date(Date.now() - 3600_000).toISOString();
  main
    .prepare(
      `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at, registered_at)
       VALUES ('dr_1', 'runmyfirm.com', 'w5', 'u1', 1, 'registered', 1000, 1000, 1300, '{}', ?1, ?1, ?1, ?1)`
    )
    .run(regAt);
  resend = [];
  const t = weeklyUpdateTool(updateCtx("w5", "Fresh")) as any;
  for (const text of ["Website: https://www.runmyfirm.com is live.", "Your domain runmyfirm.com is being secured."]) {
    const out = await t.execute({ text });
    assert.match(out.error, /names runmyfirm\.com, registered less than a day ago: .*Spam\. Send it without the domain's name/, text);
  }
  assert.equal(resend.length, 0);
  assert.equal((await t.execute({ text: "Your new domain is being secured. Website: https://fresh.openpolsia.app" })).sent, true, "without its name");
  assert.equal((await t.execute({ text: "See notrunmyfirm.community for ideas, nothing else." })).sent, true, "another domain that contains its letters");
  main.prepare(`UPDATE domain_registration SET registered_at = ? WHERE id = 'dr_1'`).run(new Date(Date.now() - 27 * 3600_000).toISOString());
  assert.equal((await t.execute({ text: "Website: https://www.runmyfirm.com is live." })).sent, true, "a day later");
  main.exec("DELETE FROM daily_cap");
});

await test("sendWeeklyUpdate: a failed send isn't recorded (the weekly review isn't set up by an email that never went out); eval companies: recorded, nothing sent", async () => {
  addCompany("w3", "u3", "Gamma", { created: T0, used: T0 });
  resend = [];
  resendFails = true;
  const out = await (weeklyUpdateTool(updateCtx("w3", "Gamma")) as any).execute({ text: "Tried X, result Y. Nothing waits for you." });
  resendFails = false;
  assert.match(out.error, /didn't go out/);
  assert.equal(row("w3"), undefined);
  const dry = await (weeklyUpdateTool(updateCtx("w3", "Gamma", { mailDryRun: true })) as any).execute({ text: "Tried X, result Y. Nothing waits for you." });
  assert.equal(dry.dryRun, true);
  assert.equal(resend.length, 0);
  assert.equal(row("w3").updates, 1);
  main.exec("DELETE FROM weekly_review WHERE company_id = 'w3'");
  main.exec("DELETE FROM daily_cap");
});

// ---------- The reminders ----------

await test("reminders: day 1, then weekly, at most 4; never before 24 hours; none in between", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("n1", "u1", "Acme", { created: T0 - 2 * 3600_000, used: T0 });
  resend = [];
  assert.equal(await cronOn(T0), 0, "made 2 hours ago: not yet");
  assert.equal(await cronOn(T0 + DAY), 1, "the next day: the first");
  assert.equal(await cronOn(T0 + 2 * DAY), 0, "not the day after");
  assert.equal(await cronOn(T0 + 7 * DAY), 0, "6 days later: not yet");
  assert.equal(await cronOn(T0 + 8 * DAY), 1, "a week after the first");
  assert.equal(await cronOn(T0 + 15 * DAY), 1);
  assert.equal(await cronOn(T0 + 22 * DAY), 1);
  assert.equal(await cronOn(T0 + 29 * DAY), 0, "4 is the most");
  assert.equal(await cronOn(T0 + 60 * DAY), 0);
  const sent = nudgesTo("ann@example.com");
  assert.equal(sent.length, NUDGE_MAX);
  assert.deepEqual(sent.map((s) => s.body.text.match(/this is (\d) of 4/)?.[1]), ["1", "2", "3", "4"]);
  assert.equal(row("n1").nudges, 4);
  assert.deepEqual(sent.map((s) => s.key), [1, 8, 15, 22].map((d) => `weekly-nudge-n1-${iso(T0 + d * DAY).slice(0, 10)}`));
});

await test("reminders: stop as soon as a weekly update arrives; when it stops for 8 days they start again from 1, saying it stopped", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("n2", "u1", "Acme", { created: T0 - 2 * DAY, used: T0 });
  resend = [];
  assert.equal(await cronOn(T0), 1);
  await recordWeeklyUpdate(DB, "n2", T0 + 3 * DAY);
  assert.equal(row("n2").nudges, 0, "set back");
  for (const d of [7, 8, 9, 10, 11]) assert.equal(await cronOn(T0 + d * DAY), 0, `day ${d}: set up`);
  // The routine stops: the last update on day 3, nothing since
  assert.equal(await cronOn(T0 + 12 * DAY), 1, "8 days without one");
  const last = nudgesTo("ann@example.com").at(-1)!.body;
  assert.equal(last.subject, "Your weekly review for Acme stopped");
  assert.match(last.text, /Acme's weekly update hasn't arrived since 10 December\./);
  assert.match(last.text, /this is 1 of 4/);
  assert.match(last.text, /These reminders stop once a weekly update arrives again/);
});

await test("reminders: one a day per founder (a second company the next day); not paused, eval, long-unused or other-owner companies", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("p1", "u1", "First", { created: T0 - 3 * DAY, used: T0 });
  addCompany("p2", "u1", "Second", { created: T0 - 2 * DAY, used: T0 });
  addCompany("p3", "u3", "Paused", { created: T0 - 3 * DAY, used: T0, active: 0 });
  addCompany("p4", "u3", "Eval", { created: T0 - 3 * DAY, used: T0 });
  main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('p4', 'paid', ?)`).run(iso(T0));
  addCompany("p5", "u3", "Old", { created: T0 - 90 * DAY, used: T0 - 45 * DAY });
  addCompany("p6", "u3", "Old but used", { created: T0 - 90 * DAY, used: T0 - 2 * DAY });
  resend = [];
  assert.equal(await cronOn(T0), 2, "First (u1) and Old but used (u3)");
  assert.deepEqual(resend.map((s) => s.body.subject).sort(), ["Set up your weekly review for First", "Set up your weekly review for Old but used"]);
  assert.equal(row("p2").nudges, 0, "the claim was given back");
  assert.equal(row("p2").last_nudge_at, null);
  assert.equal(await cronOn(T0 + DAY), 1);
  assert.equal(resend.at(-1)!.body.subject, "Set up your weekly review for Second");
  for (const id of ["p3", "p4", "p5"]) assert.equal(row(id), undefined, id);
});

await test("reminders, pricing v3: company.active = 0 is an old slot flag, so that company is reminded too", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("v1", "u3", "Slotless", { created: T0 - 3 * DAY, used: T0, active: 0 });
  resend = [];
  assert.equal(await cronOn(T0), 0, "before v3: paused, not reminded");
  main.exec("DELETE FROM daily_cap");
  assert.equal(await sendWeeklyNudges({ ...env, PRICING_V3_FROM: "2020-01-01T00:00:00Z" }, T0, { pauseMs: 0 }), 1, "v3: reminded");
  assert.equal(resend.at(-1)!.body.subject, "Set up your weekly review for Slotless");
});

await test("reminders: a failed send gives its place back (tried again the next day)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("f1", "u1", "Acme", { created: T0 - 3 * DAY, used: T0 });
  resend = [];
  resendFails = true;
  assert.equal(await cronOn(T0), 0);
  resendFails = false;
  assert.equal(row("f1").nudges, 0);
  assert.equal(row("f1").last_nudge_at, null);
  assert.equal(await cronOn(T0 + DAY), 1);
  assert.equal(row("f1").nudges, 1);
});

await test("reminders: the text (no unfilled placeholders, the sentence to paste, the docs link, the stop link behind link text in HTML), List-Unsubscribe with one-click", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("t1", "u1", "Acme & Co", { created: T0 - 3 * DAY, used: T0 });
  resend = [];
  await cronOn(T0);
  const s = resend[0];
  const b = s.body;
  assert.equal(b.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.deepEqual(b.to, ["ann@example.com"]);
  assert.equal(b.subject, "Set up your weekly review for Acme & Co");
  const stop = await stopUrl(SECRET, "u1", BRANDS.openpolsia);
  assert.equal(
    b.text,
    [
      "Hi Ann,",
      "",
      "Acme & Co has no weekly review yet. Once a week, Claude checks your visitors, sign-ups and revenue, and emails you what to do this week.",
      "",
      "To set it up, say this to Claude (with OpenPolsia connected):",
      "",
      "  set up my weekly review",
      "",
      "How it works: https://openpolsia.com/docs#weekly-review",
      "",
      "These reminders stop once your first weekly update arrives (this is 1 of 4).",
      `Stop these reminders: ${stop}`,
      "",
      "OpenPolsia"
    ].join("\n")
  );
  assert.doesNotMatch(b.text + b.html, /\{\{|\}\}|undefined|null|NaN|<company|<first/i, "no placeholders left");
  assert.ok(b.html.includes(`<a href="${stop}" style="color:#666">Stop these reminders</a>`), "stop link behind its text");
  assert.ok(b.html.includes(`<a href="https://openpolsia.com/docs#weekly-review">How it works</a>`));
  assert.ok(b.html.includes("Acme &amp; Co has no weekly review yet"), "escaped");
  assert.ok(b.html.includes(SETUP_PHRASE));
  assert.deepEqual(b.headers, { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  assert.ok(stop.startsWith("https://openpolsia.com" + STOP_PATH + "u1."));
  // No name on the account: "Hi there"
  assert.match(nudgeEmail({ brand: BRANDS.openpolsia, firstName: "there", companyName: "X", n: 2, lastUpdateAt: null, stopUrl: "https://s" }).text, /^Hi there,/);
});

await test("reminders: a Firmkit company's are Firmkit's: sender, text, docs and stop link on firmkit.cc", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("b1", "u2", "Boxes", { created: T0 - 3 * DAY, used: T0, brand: "firmkit" });
  resend = [];
  await cronOn(T0);
  const b = resend[0].body;
  assert.equal(b.from, "Firmkit <noreply@firmkit.cc>");
  assert.match(b.text, /with Firmkit connected/);
  assert.match(b.text, /How it works: https:\/\/firmkit\.cc\/docs#weekly-review/);
  assert.match(b.text, /Stop these reminders: https:\/\/firmkit\.cc\/weekly-review\/stop\/u2\./);
  assert.match(b.text, /\n\nFirmkit$/);
  assert.doesNotMatch(b.text + b.html + JSON.stringify(b.headers), /OpenPolsia|openpolsia\.com/);
});

await test("reminders: at most 8 per company in all, also when the weekly review keeps lapsing", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  // Used over MCP all along (the routine's own calls)
  addCompany("l1", "u1", "Acme", { created: T0 - 2 * DAY, used: T0 + 400 * DAY });
  resend = [];
  let day = 0;
  for (let round = 0; round < 4; round++) {
    // Four reminders a week apart, then an update, then it lapses again
    for (let i = 0; i < NUDGE_MAX; i++, day += 7) await cronOn(T0 + day * DAY);
    await recordWeeklyUpdate(DB, "l1", T0 + day * DAY);
    day += FRESH_DAYS + 1;
  }
  assert.equal(nudgesTo("ann@example.com").length, NUDGE_LIFETIME_MAX);
  assert.equal(row("l1").total_nudges, NUDGE_LIFETIME_MAX);
  assert.equal(await cronOn(T0 + (day + 30) * DAY), 0);
});

await test("reminders: the weekly review's not to a founder whose only live connections are ChatGPT's; one Claude connection still gets them", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("g1", "Gee", "gee@example.com");
  addUser("g2", "Hal", "hal@example.com");
  addCompany("c1", "g1", "OnlyChat", { created: T0 - 2 * DAY, used: T0 });
  addCompany("c2", "g2", "Mixed", { created: T0 - 2 * DAY, used: T0 });
  addCompany("c3", "u3", "Claude only", { created: T0 - 2 * DAY, used: T0 });
  grant("a", "g1", "https://chatgpt.com/oauth/client.json", "ChatGPT");
  grant("b", "g1", "claude-old", "Claude", iso(T0 - DAY)); // revoked: doesn't count
  grant("c", "g2", "https://chatgpt.com/oauth/client.json", "ChatGPT");
  grant("d", "g2", "claude-1", "Claude");
  resend = [];
  assert.equal(await cronOn(T0), 2);
  assert.deepEqual(resend.map((s) => s.body.to[0]).sort(), ["cy@example.com", "hal@example.com"]);
  assert.equal(row("c1"), undefined, "nothing claimed for the ChatGPT-only founder");
});

// ---------- Connect first: founders who never connected an AI ----------

await test("connect first: a founder without any connection gets the connect email (newest company only, made at any time), weekly, at most 4; nothing about the weekly review", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("k1", "Kim Old", "kim@example.com");
  addCompany("k-old", "k1", "Older Co", { created: T0 - 400 * DAY });
  addCompany("k-new", "k1", "Newer Co", { created: T0 - 200 * DAY });
  resend = [];
  for (const d of [0, 1, 7, 14, 21, 28, 60]) await cronOn(T0 + d * DAY);
  const sent = resend.filter((x) => x.body.to[0] === "kim@example.com");
  assert.deepEqual(sent.map((x) => x.body.subject), Array(NUDGE_MAX).fill("Connect Newer Co to your AI"));
  assert.deepEqual(sent.map((x) => x.body.text.match(/this is (\d) of 4/)?.[1]), ["1", "2", "3", "4"]);
  assert.deepEqual(sent.map((x) => x.key), [0, 7, 14, 21].map((d) => `connect-nudge-k-new-${iso(T0 + d * DAY).slice(0, 10)}`));
  assert.equal(row("k-old"), undefined, "one company per founder");
  assert.equal(row("k-new").connect_nudges, 4);
  assert.equal(row("k-new").nudges, 0);
  assert.equal(row("k-new").total_nudges, 4);
});

await test("connect first: the text (what changed, the connector address with ?ref=email, the guides, what the AI can do, the stop link) and List-Unsubscribe", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("k2", "Lou", "lou@example.com");
  addCompany("k2c", "k2", "Lou's Shop", { created: T0 - 90 * DAY });
  resend = [];
  await cronOn(T0);
  const b = resend[0].body;
  const stop = await stopUrl(SECRET, "k2", BRANDS.openpolsia);
  assert.equal(b.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.equal(b.subject, "Connect Lou's Shop to your AI");
  assert.equal(
    b.text,
    [
      "Hi Lou,",
      "",
      "OpenPolsia has changed: the dashboard and the built-in AI are gone. You now run Lou's Shop from your own AI, such as Claude, ChatGPT or Cursor. Your website and documents are still there.",
      "",
      "To connect, add this connector address in your AI:",
      "",
      "  https://openpolsia.com/mcp?ref=email",
      "",
      "Steps for your AI: https://openpolsia.com/agents",
      "",
      "Your AI can then change and deploy your website, answer customer email, and check your visitors, sign-ups and payments.",
      "",
      "These reminders stop once you connect (this is 1 of 4).",
      `Stop these reminders: ${stop}`,
      "",
      "OpenPolsia"
    ].join("\n")
  );
  assert.ok(b.html.includes(`<a href="https://openpolsia.com/agents">Steps for your AI</a>`));
  assert.ok(b.html.includes(`<a href="${stop}" style="color:#666">Stop these reminders</a>`));
  assert.doesNotMatch(b.text + b.html, /\{\{|\}\}|undefined|null|NaN|weekly review/i);
  assert.deepEqual(b.headers, { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
});

await test("connect first: stops as soon as they connect (any connection, revoked too); then the weekly review's reminders, a week after the last, counting toward the 8", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("k3", "Max", "max@example.com");
  addCompany("k3c", "k3", "Max Co", { created: T0 - 90 * DAY });
  resend = [];
  await cronOn(T0);
  await cronOn(T0 + 7 * DAY);
  grant("k3-claude", "k3", "claude-client", "Claude", iso(T0 + 8 * DAY));
  main.prepare(`UPDATE "company" SET last_used_at = ? WHERE id = 'k3c'`).run(iso(T0 + 8 * DAY));
  assert.equal(await cronOn(T0 + 9 * DAY), 0, "a week since the last one");
  assert.equal(await cronOn(T0 + 14 * DAY), 1);
  for (const d of [21, 28, 35, 42, 49]) await cronOn(T0 + d * DAY);
  const subjects = resend.filter((x) => x.body.to[0] === "max@example.com").map((x) => x.body.subject);
  assert.deepEqual(subjects, ["Connect Max Co to your AI", "Connect Max Co to your AI", ...Array(4).fill("Set up your weekly review for Max Co")]);
  const w = row("k3c");
  assert.deepEqual([w.connect_nudges, w.nudges, w.total_nudges], [2, 4, 6]);
});

await test("connect first: a Firmkit founder's is Firmkit's (firmkit.cc/mcp?ref=email, firmkit.cc/agents, the stop link)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("k4", "Ned", "ned@example.com", "firmkit");
  addCompany("k4c", "k4", "Crates", { created: T0 - 10 * DAY, brand: "firmkit" });
  resend = [];
  await cronOn(T0);
  const b = resend[0].body;
  assert.equal(b.from, "Firmkit <noreply@firmkit.cc>");
  assert.match(b.text, /^Firmkit has changed: /m);
  assert.match(b.text, /^  https:\/\/firmkit\.cc\/mcp\?ref=email$/m);
  assert.match(b.text, /Steps for your AI: https:\/\/firmkit\.cc\/agents/);
  assert.match(b.text, /Stop these reminders: https:\/\/firmkit\.cc\/weekly-review\/stop\/k4\./);
  assert.doesNotMatch(b.text + b.html, /OpenPolsia|openpolsia\.com/);
});

// ---------- Both emails in each brand ----------

await test("brand: both emails rendered for an OpenPolsia and a Firmkit company: the brand's name, links on its site, the stop link; otherwise word for word the same", async () => {
  const o = BRANDS.openpolsia;
  const f = BRANDS.firmkit;
  assert.equal(connectUrl(o), "https://openpolsia.com/mcp?ref=email");
  assert.equal(connectUrl(f), "https://firmkit.cc/mcp?ref=email");
  assert.equal(agentsUrl(o), "https://openpolsia.com/agents");
  assert.equal(agentsUrl(f), "https://firmkit.cc/agents");
  assert.equal(docsUrl(o), "https://openpolsia.com/docs#weekly-review");
  assert.equal(docsUrl(f), "https://firmkit.cc/docs#weekly-review");
  const who = async (brand: typeof o) => ({ brand, firstName: "Ann", companyName: "Acme", n: 1, stopUrl: await stopUrl(SECRET, "u1", brand) });
  const mails = async (brand: typeof o) => ({
    connect: connectEmail(await who(brand)),
    setup: nudgeEmail({ ...(await who(brand)), lastUpdateAt: null }),
    stopped: nudgeEmail({ ...(await who(brand)), lastUpdateAt: iso(T0 - 10 * DAY) })
  });
  const op = await mails(o);
  const fk = await mails(f);
  // OpenPolsia's
  assert.match(op.connect.text, /^OpenPolsia has changed: /m);
  assert.match(op.connect.text, /^  https:\/\/openpolsia\.com\/mcp\?ref=email$/m);
  assert.ok(op.connect.html.includes(`<a href="https://openpolsia.com/agents">Steps for your AI</a>`));
  assert.match(op.setup.text, /\(with OpenPolsia connected\):/);
  assert.match(op.stopped.text, /it lost the OpenPolsia connector\./);
  assert.ok(op.setup.html.includes(`<a href="https://openpolsia.com/docs#weekly-review">How it works</a>`));
  for (const m of Object.values(op)) {
    assert.match(m.text, /Stop these reminders: https:\/\/openpolsia\.com\/weekly-review\/stop\/u1\./);
    assert.match(m.text, /\n\nOpenPolsia$/);
    assert.ok(m.html.includes("<p style=\"margin:0 0 14px\">OpenPolsia</p>"));
  }
  // Firmkit's
  assert.match(fk.connect.text, /^Firmkit has changed: /m);
  assert.match(fk.connect.text, /^  https:\/\/firmkit\.cc\/mcp\?ref=email$/m);
  assert.ok(fk.connect.html.includes(`<a href="https://firmkit.cc/agents">Steps for your AI</a>`));
  assert.match(fk.setup.text, /\(with Firmkit connected\):/);
  assert.match(fk.stopped.text, /it lost the Firmkit connector\./);
  assert.ok(fk.setup.html.includes(`<a href="https://firmkit.cc/docs#weekly-review">How it works</a>`));
  for (const m of Object.values(fk)) {
    assert.match(m.text, /Stop these reminders: https:\/\/firmkit\.cc\/weekly-review\/stop\/u1\./);
    assert.match(m.text, /\n\nFirmkit$/);
    assert.ok(m.html.includes("<p style=\"margin:0 0 14px\">Firmkit</p>"));
    assert.doesNotMatch(m.subject + m.text + m.html, /OpenPolsia|openpolsia/i);
  }
  // The rest word for word: Firmkit's text is OpenPolsia's with the name and the site swapped
  const swap = (t: string) => t.replace(/OpenPolsia/g, "Firmkit").replace(/openpolsia\.com/g, "firmkit.cc");
  for (const k of ["connect", "setup", "stopped"] as const) {
    assert.equal(fk[k].subject, op[k].subject);
    // The stop links' signatures are the same (the founder's id only); only the host differs
    assert.equal(fk[k].text, swap(op[k].text), k);
    assert.equal(fk[k].html, swap(op[k].html), k);
  }
});

await test("brand: the company's and founder's names are data, sent as written (a Firmkit company called \"OpenPolsia Fans\" keeps its name)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("b2", "u2", "OpenPolsia Fans", { created: T0 - 3 * DAY, used: T0, brand: "firmkit" });
  resend = [];
  await cronOn(T0);
  const b = resend[0].body;
  assert.equal(b.from, "Firmkit <noreply@firmkit.cc>");
  assert.equal(b.subject, "Set up your weekly review for OpenPolsia Fans");
  assert.match(b.text, /^OpenPolsia Fans has no weekly review yet\./m);
  assert.match(b.text, /with Firmkit connected/);
  assert.match(b.text, /\n\nFirmkit$/);
});

// ---------- The stop link ----------

await test("stop link: GET (the email) and POST (one-click unsubscribe) stop every reminder of that founder; a wrong, cut or other founder's link doesn't", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review; DELETE FROM weekly_review_stop;`);
  addCompany("s1", "u1", "Acme", { created: T0 - 3 * DAY, used: T0 });
  addCompany("s2", "u1", "Acme Two", { created: T0 - 3 * DAY, used: T0 });
  addCompany("s3", "u3", "Gamma", { created: T0 - 3 * DAY, used: T0 });
  const stop = await stopUrl(SECRET, "u1", BRANDS.openpolsia);
  const other = await stopUrl(SECRET, "u3", BRANDS.openpolsia);
  const hit = (u: string, method = "GET") => handleWeeklyReviewStop(new Request(u, { method }), env, new URL(u));
  // Wrong signature, someone else's id with u1's signature, cut
  const sig = stop.slice(stop.lastIndexOf(".") + 1);
  for (const bad of [stop.slice(0, -2) + "xx", other.slice(0, other.lastIndexOf(".") + 1) + sig, stop.slice(0, stop.lastIndexOf(".")), `https://openpolsia.com${STOP_PATH}`]) {
    const r = await hit(bad);
    assert.equal(r.status, 404, bad);
    assert.match(await r.text(), /Link not valid/);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM weekly_review_stop`)[0].n, 0);
  assert.equal((await hit(stop, "DELETE")).status, 405);
  const r = await hit(stop);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /You won't get reminders about the weekly review again/);
  assert.equal((await hit(stop)).status, 200, "twice is fine");
  assert.equal((await hit(other, "POST")).status, 200, "one-click POST");
  assert.deepEqual(q(`SELECT user_id FROM weekly_review_stop ORDER BY user_id`).map((x) => x.user_id), ["u1", "u3"]);
  resend = [];
  for (const d of [0, 1, 8, 15, 22]) await cronOn(T0 + d * DAY);
  assert.equal(resend.length, 0, "never again, for any of their companies");
  // ... weekly updates still go out: the founder pauses their own task for that
  assert.equal((await (weeklyUpdateTool(updateCtx("s1", "Acme")) as any).execute({ text: "Tried X, result Y. Nothing waits." })).sent, true);
  // Firmkit's host answers in Firmkit's name
  // A Firmkit founder's link is on firmkit.cc and verifies there; the
  // signature doesn't depend on the host, so the same link on
  // openpolsia.com verifies too
  const fk = await stopUrl(SECRET, "u2", BRANDS.firmkit);
  assert.ok(fk.startsWith("https://firmkit.cc" + STOP_PATH + "u2."), fk);
  const fkRes = await hit(fk);
  assert.equal(fkRes.status, 200);
  const fkPage = await fkRes.text();
  assert.match(fkPage, /<title>Firmkit<\/title>/);
  assert.match(fkPage, /You won't get reminders about the weekly review again/);
  const onOp = fk.replace("https://firmkit.cc", "https://openpolsia.com");
  assert.equal((await hit(onOp)).status, 200);
  assert.equal((await hit(onOp.slice(0, -2) + "xx")).status, 404, "a wrong signature on either host");
  assert.equal((await hit(fk.slice(0, -2) + "xx")).status, 404);
  assert.ok(q(`SELECT user_id FROM weekly_review_stop`).some((x) => x.user_id === "u2"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
