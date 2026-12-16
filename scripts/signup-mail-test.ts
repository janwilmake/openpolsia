// Checks for "You got your first sign-up" (src/platform/signup-mail.ts):
// node scripts/check.mjs signup-mail. The real worker with D1 on Node's
// SQLite (every migration, in order), Resend faked. One case per test:
// - the first live sign-up: one email to the owner's confirmed address, no
//   visitor's data in it, one next step (a link that opens their AI), a
//   stop link and the one-click header;
// - later ones: no email, then at most one summary a day with how many;
// - a company that had sign-ups before: no "first", the summary;
// - stop: GET only asks, POST stops it, forged links, a next owner;
// - the next link: their AI with the message, no AI: the connect page;
// - where sign-ups come from: only live ones, static forms (also the old
//   builders' forms pointed at /signup?f=old) and worker apps alike.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { NEXT_PATH, STOP_PATH, SUMMARY_GAP_MS, liveSignupTotal, nextUrl, noteSignup, retrySignupFirsts, sendSignupSummaries, setSignupMail, signupMailSwitch, stopUrl } from "../src/platform/signup-mail";
import { toolRole } from "../src/platform/tool-roles";
import { handleStaticSignup } from "../src/capabilities/hosting/static-signups";
import { BRANDS } from "../src/platform/brand";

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

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const exec = (q: string, args: any[]) => {
    if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    }
    return { success: true, results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: {} };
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
  return { prepare: (q: string) => stmt(q), batch: async (list: any[]) => list.map((s) => s._exec()) } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
main.exec("PRAGMA foreign_keys = OFF");
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const NOW = new Date().toISOString();
const T0 = Date.now();
run(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES ('dcr_claude', 'Claude', '["https://claude.ai/api/mcp/auth_callback"]', 'dcr', ?)`, NOW);
function user(id: string, email: string, o: { verified?: number; ai?: boolean } = {}) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`, id, id, email, o.verified ?? 1, NOW, NOW);
  if (o.ai !== false) run(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at) VALUES (?, ?, 'full', 'dcr_claude', 'Claude', ?)`, "g_" + id, id, NOW);
}
const company = (id: string, userId: string, name: string) => run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'idea', ?)`, id, userId, name, id, NOW);

let mails: { key: string | null; body: any }[] = [];
/** Resend fails this many next sends */
let failing = 0;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url !== "https://api.resend.com/emails") throw new Error("no network in checks: " + url);
  if (failing > 0) {
    failing--;
    return new Response("down", { status: 500 });
  }
  mails.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
  return Response.json({ id: "re_" + mails.length });
}) as typeof fetch;
/** What the company's object counts when the cron asks again (company-do.ts signupMailRetry) */
let recount: () => Promise<number> = () => Promise.resolve(1);
const COMPANY_DO = { idFromName: (n: string) => n, get: (id: string) => ({ signupMailRetry: async () => void (await noteSignup(env, id, () => recount(), Date.now(), true)) }) };
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x" };
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const open = (url: string, init: RequestInit = {}) => {
  const req = new Request(url, { redirect: "manual", ...init });
  req.headers.set("user-agent", BROWSER);
  return worker.fetch(req, env, ctx);
};
const one = () => Promise.resolve(1);

user("ann", "ann@owner.example");
user("bob", "bob@owner.example", { ai: false });
user("cy", "cy@owner.example", { verified: 0 });
company("bakery", "ann", "Sample Bakery");
company("shop", "ann", "Old Shop");
company("bobco", "bob", "Bob Co");
company("cyco", "cy", "Cy Co");

await test("the first live sign-up: one email to the owner, no visitor's data, one next step, stop and the one-click header", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "bakery", one), "first: sent");
  assert.equal(mails.length, 1);
  const m = mails[0].body;
  assert.deepEqual(m.to, ["ann@owner.example"]);
  assert.equal(m.subject, "You got your first sign-up");
  const [line, , next, , stop] = m.text.split("\n");
  assert.equal(line, "Someone signed up on Sample Bakery's website: your first sign-up. Write to them today, while they still remember you.");
  assert.match(next, new RegExp(`^Write to them with OpenPolsia: ${ORIGIN}${NEXT_PATH}bakery\\.[A-Za-z0-9_-]{43}$`));
  assert.match(stop, new RegExp(`^Stop these emails: ${ORIGIN}${STOP_PATH}bakery\\.[A-Za-z0-9_-]{43}$`));
  assert.match(m.headers["List-Unsubscribe"], new RegExp(`^<${ORIGIN}${STOP_PATH}bakery\\.`));
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.match(m.html, />Write to them with OpenPolsia</, "the button");
  assert.match(m.html, />Stop these emails<\/a>/);
  assert.equal(mails[0].key, "signup-first-bakery", "once per company, however often it is tried");
  assert.deepEqual(q(`SELECT pending, first_at IS NOT NULL AS first FROM signup_mail WHERE company_id = 'bakery'`)[0], { pending: 0, first: 1 });
});

await test("later sign-ups: no email; once 24 hours passed, one summary with how many; then nothing until the next", async () => {
  mails = [];
  for (let i = 0; i < 3; i++) assert.equal(await noteSignup(env, "bakery", () => Promise.reject(new Error("not asked"))), "counted");
  assert.equal(mails.length, 0);
  assert.equal(await sendSignupSummaries(env, T0 + 3600_000), 0, "not within 24 hours");
  assert.equal(await sendSignupSummaries(env, T0 + SUMMARY_GAP_MS + 60_000), 1);
  const m = mails[0].body;
  assert.equal(m.subject, "3 new sign-ups in Sample Bakery");
  assert.match(m.text, /^3 more people signed up on Sample Bakery's website since our last email\.\n/);
  assert.match(m.text, /Write to them with OpenPolsia: /);
  assert.equal(await sendSignupSummaries(env, T0 + 2 * SUMMARY_GAP_MS + 60_000), 0, "nothing new");
  await noteSignup(env, "bakery", one);
  assert.equal(await sendSignupSummaries(env, T0 + 2 * SUMMARY_GAP_MS + 120_000), 1);
  assert.equal(mails.at(-1)!.body.subject, "1 new sign-up in Sample Bakery");
});

await test("a company that had sign-ups before these emails: no \"first\", the next summary instead", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "shop", () => Promise.resolve(12)), "had sign-ups before: in the next summary");
  assert.equal(mails.length, 0);
  assert.equal(await sendSignupSummaries(env, T0), 1);
  assert.equal(mails[0].body.subject, "1 new sign-up in Old Shop");
  assert.match(mails[0].body.text, /^One person signed up on Old Shop's website\.\n/, "no \"since our last email\" in the first email it gets");
});

company("retry", "ann", "Retry Co");
company("flaky", "ann", "Flaky Co");

await test("counting fails: no \"first\" on a guess; the next hour asks the company again and then it goes", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "retry", () => Promise.reject(new Error("D1 down"))), "not counted: again next hour");
  assert.equal(await noteSignup(env, "retry", () => Promise.reject(new Error("not asked"))), "counted", "a second one meanwhile is counted");
  assert.equal(mails.length, 0);
  assert.equal(await sendSignupSummaries(env, T0 + 3 * SUMMARY_GAP_MS), 0, "no summary before its first");
  recount = () => Promise.reject(new Error("still down"));
  assert.equal(await retrySignupFirsts(env), 1);
  assert.equal(mails.length, 0, "still not counted: still nothing");
  recount = () => Promise.resolve(2);
  await retrySignupFirsts(env);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].body.subject, "You got your first sign-ups");
  assert.match(mails[0].body.text, /^2 people signed up on Retry Co's website: your first sign-ups\./);
  assert.equal(await retrySignupFirsts(env), 0, "done");
});

await test("a send that fails keeps what waits: the first is tried again the next hour, a summary's count stays", async () => {
  mails = [];
  failing = 1;
  assert.match(await noteSignup(env, "flaky", one), /^first: failed/);
  assert.equal(q(`SELECT recount, pending FROM signup_mail WHERE company_id = 'flaky'`)[0].recount, 1);
  recount = () => Promise.resolve(1);
  await retrySignupFirsts(env);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].body.subject, "You got your first sign-up");
  await noteSignup(env, "flaky", one);
  await noteSignup(env, "flaky", one);
  failing = 1;
  assert.equal(await sendSignupSummaries(env, T0 + 30 * SUMMARY_GAP_MS), 0);
  assert.equal(q(`SELECT pending FROM signup_mail WHERE company_id = 'flaky'`)[0].pending, 2, "the count waits");
  assert.equal(await sendSignupSummaries(env, T0 + 30 * SUMMARY_GAP_MS + 3600_000), 1);
  assert.equal(mails.at(-1)!.body.subject, "2 new sign-ups in Flaky Co");
});

company("waits", "ann", "Waits Co");

await test("the owner turns them off while a retry waits: the hourly retry sends nothing", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "waits", () => Promise.reject(new Error("D1 down"))), "not counted: again next hour");
  assert.deepEqual(await setSignupMail(DB, "waits", false, { kind: "user", userId: "ann", via: "page" }), { on: false });
  recount = () => Promise.resolve(1);
  await retrySignupFirsts(env);
  assert.equal(mails.length, 0);
  assert.equal(await retrySignupFirsts(env), 0, "and it isn't tried again");
  assert.equal(await sendSignupSummaries(env, T0 + 40 * SUMMARY_GAP_MS), 0);
});

await test("an owner without a confirmed address gets nothing", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "cyco", one), "first: no address");
  assert.equal(mails.length, 0);
});

await test("the next link: the owner's own AI with the message (the company, no visitor); forged: 404; no AI: the connect page", async () => {
  const link = await nextUrl(SECRET, { id: "bakery", user_id: "ann" }, BRANDS.openpolsia);
  const r = await open(link);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `https://claude.ai/new?q=${encodeURIComponent("Use OpenPolsia to look at the new sign-ups of my company bakery and write to them.")}`);
  assert.equal((await open(link.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).status, 404);
  assert.equal((await open(link.replace("/bakery.", "/shop."))).status, 404);
  const bob = await open(await nextUrl(SECRET, { id: "bobco", user_id: "bob" }, BRANDS.openpolsia));
  assert.equal(bob.headers.get("location"), `${ORIGIN}/start/ai`);
});

await test("stop: GET only asks, POST (also a mail app's one-click) stops the summaries, in the company's activity; a next owner gets them again", async () => {
  mails = [];
  const stop = await stopUrl(SECRET, { id: "bakery", user_id: "ann" }, BRANDS.openpolsia);
  const ask = await open(stop);
  assert.match(await ask.text(), /<form method="post"><button>Stop these emails<\/button><\/form>/);
  assert.equal(q(`SELECT off_by FROM signup_mail WHERE company_id = 'bakery'`)[0].off_by, null);
  assert.equal((await open(stop.replace(/.$/, (c) => (c === "A" ? "B" : "A")), { method: "POST" })).status, 404);
  assert.equal((await open(stop, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } })).status, 200);
  assert.equal(q(`SELECT off_by FROM signup_mail WHERE company_id = 'bakery'`)[0].off_by, "ann");
  assert.equal(q(`SELECT detail FROM company_audit WHERE company_id = 'bakery' AND action = 'company.signupMail'`)[0].detail, "off");
  await noteSignup(env, "bakery", one);
  assert.equal(await sendSignupSummaries(env, T0 + 10 * SUMMARY_GAP_MS), 0);
  run(`UPDATE "company" SET user_id = 'bob' WHERE id = 'bakery'`);
  try {
    assert.equal(await sendSignupSummaries(env, T0 + 10 * SUMMARY_GAP_MS), 1, "the next owner");
    assert.deepEqual(mails.at(-1)!.body.to, ["bob@owner.example"]);
  } finally {
    run(`UPDATE "company" SET user_id = 'ann' WHERE id = 'bakery'`);
  }
});

await test("on again: on the company's page or through their AI (updateCompany signupMail, the owner's alone), as forwarding; summaries go again", async () => {
  mails = [];
  assert.deepEqual(await signupMailSwitch(DB, "bakery"), { on: false }, "stopped above");
  assert.equal(toolRole("updateCompany", { signupMail: true }), "owner");
  assert.match(readFileSync(join(ROOT, "src/mcp/tools/company.ts"), "utf8"), /signupMail: z\s*\.boolean\(\)/, "one more field on updateCompany, no new tool");
  const r = await open(`${ORIGIN}/api/company/bakery/signup-mail`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ on: true }) });
  assert.equal(r.status, 401, "the page's switch needs the owner signed in");
  assert.deepEqual(await setSignupMail(DB, "bakery", true, { kind: "mcp", userId: "ann", via: "mcp" }), { on: true });
  assert.equal(q(`SELECT detail FROM company_audit WHERE company_id = 'bakery' AND action = 'company.signupMail' ORDER BY rowid DESC LIMIT 1`)[0].detail, "on");
  await noteSignup(env, "bakery", one);
  assert.equal(await sendSignupSummaries(env, T0 + 20 * SUMMARY_GAP_MS), 1);
  assert.deepEqual(mails.at(-1)!.body.to, ["ann@owner.example"]);
  // Off before any sign-up, on again: no row stays behind, so the first still gets its "first"
  assert.deepEqual(await setSignupMail(DB, "bobco", false, { kind: "user", userId: "bob", via: "page" }), { on: false });
  assert.deepEqual(await setSignupMail(DB, "bobco", true, { kind: "user", userId: "bob", via: "page" }), { on: true });
  assert.deepEqual(await signupMailSwitch(DB, "bobco"), { on: true });
  assert.equal(q(`SELECT COUNT(*) AS n FROM signup_mail WHERE company_id = 'bobco'`)[0].n, 0);
  mails = [];
  assert.equal(await noteSignup(env, "bobco", one), "first: sent");
  assert.equal(await signupMailSwitch(DB, "nope"), null);
});

await test("the first counts every live app's sign-ups", async () => {
  const sql = { exec: (query: string) => main.prepare(query.replace("FROM app", "FROM (SELECT 'site' AS name, 'v1' AS production_version UNION ALL SELECT 'crm', 'v2' UNION ALL SELECT 'draft', NULL)")).all() };
  const asked: string[] = [];
  const total = await liveSignupTotal(sql, async (app) => (asked.push(app), app === "site" ? { total: 1 } : app === "crm" ? { total: 2 } : null));
  assert.equal(total, 3);
  assert.deepEqual(asked, ["site", "crm"], "only apps that are live");
});

await test("where sign-ups come from: only live ones, a static form (also an old builder's form at /signup?f=old) and a worker app alike", async () => {
  const doSrc = readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8");
  assert.match(doSrc, /onSignup: \(app, env\) => \{\n\s*if \(env !== "production"\) return;[\s\S]{0,300}this\.signupMail\(\)/, "the company object: live sign-ups only");
  const apps = readFileSync(join(ROOT, "src/capabilities/hosting/apps.ts"), "utf8");
  assert.match(apps, /if \(res\.headers\.get\(SIGNUP_HEADER\)\) \{[\s\S]{0,200}this\.o\.onSignup\?\.\(name, env\)/, "a worker app's handleSignup");
  assert.match(apps, /storeStaticSignup\(this\.sql[^\n]*\n\s*if \(out\.ok && out\.added\) \{[\s\S]{0,200}this\.o\.onSignup\?\.\(a\.name, env\)/, "a form on a site served from files");
  // The old builders' forms post to /signup?f=old: the same door, the same store
  const stored: string[] = [];
  const res = await handleStaticSignup(new Request("https://bakery.openpolsia.app/signup?f=old", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "1.2.3.4" }, body: "email=new%40visitor.example&name=Vi" }), {
    env: {},
    companyId: "bakery",
    app: "site",
    appEnv: "production",
    store: async (s) => (stored.push(s.email), { ok: true, added: true })
  });
  assert.ok(res.status < 400, String(res.status));
  assert.deepEqual(stored, ["new@visitor.example"]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
