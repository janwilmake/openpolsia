// Checks for the weekly review (src/platform/weekly-review.ts): node scripts/check.mjs
// weekly-review. D1 on Node's SQLite, Resend faked (no network).
// - Detection: set up while a weekly update reached the founder in the
//   last 8 days (sendWeeklyUpdate, or an older routine's sendMail to the
//   founder with the subject "Weekly update: ..."), not before, not after.
// - sendWeeklyUpdate: to the company owner's own address only (never an
//   argument), from the brand's noreply address, the model's text as
//   written plus our footer, at most 3 a day, a failed send not counted.
// - The reminder to connect an AI (founders without any connection): the
//   first a day after the company was made, then one a week, at most 4, none
//   once connected; never to a founder who unsubscribed or about an eval
//   company; a failed send gives its place back. The text: no unfilled
//   placeholders, the stop link behind link text in the HTML,
//   List-Unsubscribe with one-click POST; in the company's brand. None about
//   the weekly review any more.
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
  STOP_PATH,
  UPDATES_PER_DAY,
  handleWeeklyReviewStop,
  isWeeklyUpdateMail,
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
  CREATE TABLE company_member (company_id TEXT, user_id TEXT, role TEXT, created_at TEXT);
  CREATE TABLE company_audit (company_id TEXT, action TEXT);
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
const row = (id: string) => q(`SELECT * FROM weekly_review WHERE company_id = ?`, id)[0];

addUser("u1", "Ann Founder", "ann@example.com");
addUser("u2", "Bo", "bo@example.com", "firmkit");
addUser("u3", "Cy", "cy@example.com");
addUser("u4", "", "dee@example.com");
const grant = (id: string, user: string, clientId: string, name: string, revoked: string | null = null) =>
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, revoked_at) VALUES (?, ?, 'x', 'mcp', ?, ?, ?, ?)`).run(id, user, clientId, name, iso(T0), revoked);
// These founders connected Claude; the connect-first ones below have no connection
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
  assert.equal(b.from, "Firmkit <noreply@firmkit.ai>");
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

// ---------- The reminder ----------

await test("reminders: a connected founder gets none about the weekly review", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addCompany("n1", "u1", "Acme", { created: T0 - 3 * DAY, used: T0 });
  resend = [];
  for (const d of [0, 7, 14]) assert.equal(await cronOn(T0 + d * DAY), 0);
  assert.equal(resend.length, 0);
});

await test("reminders: never before 24 hours, not about an eval company; a failed send gives its place back (tried again the next day)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("e1", "Eve", "eve@example.com");
  addUser("e2", "Fay", "fay@example.com");
  addCompany("f1", "e1", "Acme", { created: T0 - 2 * 3600_000 });
  addCompany("f2", "e2", "Eval", { created: T0 - 3 * DAY });
  main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('f2', 'paid', ?)`).run(iso(T0));
  resend = [];
  assert.equal(await cronOn(T0), 0, "made 2 hours ago: not yet");
  resendFails = true;
  assert.equal(await cronOn(T0 + DAY), 0);
  resendFails = false;
  assert.equal(row("f1").connect_nudges, 0);
  assert.equal(row("f1").last_nudge_at, null);
  assert.equal(await cronOn(T0 + 2 * DAY), 1);
  assert.equal(row("f1").connect_nudges, 1);
  assert.equal(row("f2"), undefined, "eval");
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
  assert.ok(b.html.includes(`<a href="${stop}" class="el-muted"`) && b.html.includes(">Stop these reminders</a>"));
  assert.doesNotMatch(b.text + b.html, /\{\{|\}\}|undefined|null|NaN|weekly review/i);
  assert.deepEqual(b.headers, { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
});

await test("connect first: stops as soon as they connect (any connection, revoked too)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("k3", "Max", "max@example.com");
  addCompany("k3c", "k3", "Max Co", { created: T0 - 90 * DAY });
  resend = [];
  assert.equal(await cronOn(T0), 1);
  assert.equal(await cronOn(T0 + 7 * DAY), 1);
  grant("k3-claude", "k3", "claude-client", "Claude", iso(T0 + 8 * DAY));
  for (const d of [14, 21, 28]) assert.equal(await cronOn(T0 + d * DAY), 0);
});

await test("connect first: a Firmkit founder's is Firmkit's (firmkit.ai/mcp?ref=email, firmkit.ai/agents, the stop link)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("k4", "Ned", "ned@example.com", "firmkit");
  addCompany("k4c", "k4", "Crates", { created: T0 - 10 * DAY, brand: "firmkit" });
  resend = [];
  await cronOn(T0);
  const b = resend[0].body;
  assert.equal(b.from, "Firmkit <noreply@firmkit.ai>");
  assert.match(b.text, /^Firmkit has changed: /m);
  assert.match(b.text, /^  https:\/\/firmkit\.ai\/mcp\?ref=email$/m);
  assert.match(b.text, /Steps for your AI: https:\/\/firmkit\.ai\/agents/);
  assert.match(b.text, /Stop these reminders: https:\/\/firmkit\.ai\/weekly-review\/stop\/k4\./);
  assert.doesNotMatch(b.text + b.html, /OpenPolsia|openpolsia\.com/);
});

// ---------- Its brand ----------

await test("brand: the company's and founder's names are data, sent as written (a Firmkit company called \"OpenPolsia Fans\" keeps its name)", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review;`);
  addUser("b", "Bea", "bea@example.com", "firmkit");
  addCompany("b2", "b", "OpenPolsia Fans", { created: T0 - 3 * DAY, brand: "firmkit" });
  resend = [];
  await cronOn(T0);
  const b = resend[0].body;
  assert.equal(b.from, "Firmkit <noreply@firmkit.ai>");
  assert.equal(b.subject, "Connect OpenPolsia Fans to your AI");
  assert.match(b.text, /You now run OpenPolsia Fans from your own AI/);
  assert.match(b.text, /\n\nFirmkit$/);
});

// ---------- The stop link ----------

await test("stop link: opening it shows a button; that button and a one-click unsubscribe (POST) stop every reminder of that founder; a wrong, cut or other founder's link doesn't", async () => {
  main.exec(`DELETE FROM "company"; DELETE FROM weekly_review; DELETE FROM weekly_review_stop; DELETE FROM mcp_grant;`);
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
  const asks = await hit(stop);
  assert.equal(asks.status, 200);
  assert.match(await asks.text(), /<form method="post"><button[^>]*>Stop the emails</);
  assert.equal(q(`SELECT COUNT(*) AS n FROM weekly_review_stop`)[0].n, 0, "opening it stops nothing: mail scanners do");
  const r = await hit(stop, "POST");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /You won't get these reminders again/);
  assert.equal((await hit(stop, "POST")).status, 200, "twice is fine");
  assert.equal((await hit(other, "POST")).status, 200, "one-click POST");
  assert.deepEqual(q(`SELECT user_id FROM weekly_review_stop ORDER BY user_id`).map((x) => x.user_id), ["u1", "u3"]);
  resend = [];
  for (const d of [0, 1, 8, 15, 22]) await cronOn(T0 + d * DAY);
  assert.equal(resend.length, 0, "never again, for any of their companies");
  // ... weekly updates still go out: the founder pauses their own task for that
  assert.equal((await (weeklyUpdateTool(updateCtx("s1", "Acme")) as any).execute({ text: "Tried X, result Y. Nothing waits." })).sent, true);
  // Firmkit's host answers in Firmkit's name
  // A Firmkit founder's link is on firmkit.ai and verifies there; the
  // signature doesn't depend on the host, so the same link on
  // openpolsia.com verifies too
  const fk = await stopUrl(SECRET, "u2", BRANDS.firmkit);
  assert.ok(fk.startsWith("https://firmkit.ai" + STOP_PATH + "u2."), fk);
  const fkRes = await hit(fk, "POST");
  assert.equal(fkRes.status, 200);
  const fkPage = await fkRes.text();
  assert.match(fkPage, /<title>Firmkit<\/title>/);
  assert.match(fkPage, /You won't get these reminders again/);
  const onOp = fk.replace("https://firmkit.ai", "https://openpolsia.com");
  assert.equal((await hit(onOp)).status, 200);
  assert.equal((await hit(onOp.slice(0, -2) + "xx")).status, 404, "a wrong signature on either host");
  assert.equal((await hit(fk.slice(0, -2) + "xx")).status, 404);
  assert.ok(q(`SELECT user_id FROM weekly_review_stop`).some((x) => x.user_id === "u2"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
