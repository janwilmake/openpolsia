// Checks for "You got your first sign-up" (src/platform/signup-mail.ts):
// node scripts/check.mjs signup-mail. The real worker with D1 on Node's
// SQLite (every migration, in order), Resend faked. One case per test:
// - the first live sign-up: one email to the owner's confirmed address, no
//   visitor's data in it, one next step (a link that opens their AI);
// - later ones: never an email (the daily ideas report them);
// - a company that had sign-ups before: no email;
// - the stop link of older emails: they have ended; updateCompany
//   signupMail: a no-op; no switch on the company's page;
// - the next link: their AI with the message, no AI: the connect page;
// - where sign-ups come from: only live ones, static forms (also the old
//   builders' forms pointed at /signup?f=old) and worker apps alike.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { NEXT_PATH, SIGNUP_MAIL_ENDED, liveSignupTotal, nextUrl, noteSignup, retrySignupFirsts, stopUrl } from "../src/platform/signup-mail";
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

await test("the first live sign-up: one email to the owner, no visitor's data, one next step, no stop link", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "bakery", one), "first: sent");
  assert.equal(mails.length, 1);
  const m = mails[0].body;
  assert.deepEqual(m.to, ["ann@owner.example"]);
  assert.equal(m.subject, "You got your first sign-up");
  const [line, , next, ...rest] = m.text.split("\n");
  assert.equal(line, "Someone signed up on Sample Bakery's website: your first sign-up. Write to them today, while they still remember you.");
  assert.match(next, new RegExp(`^Write to them with OpenPolsia: ${ORIGIN}${NEXT_PATH}bakery\\.[A-Za-z0-9_-]{43}$`));
  assert.deepEqual(rest, [], "nothing after the next step: there is no next email to stop");
  assert.equal(m.headers?.["List-Unsubscribe"], undefined);
  assert.match(m.html, />Write to them with OpenPolsia</, "the button");
  assert.doesNotMatch(m.html, /Stop these emails/);
  assert.equal(mails[0].key, "signup-first-bakery", "once per company, however often it is tried");
  assert.deepEqual(q(`SELECT pending, first_at IS NOT NULL AS first FROM signup_mail WHERE company_id = 'bakery'`)[0], { pending: 0, first: 1 });
});

await test("later sign-ups: never an email, nothing counted up, no summary in the code or the cron", async () => {
  mails = [];
  for (let i = 0; i < 3; i++) assert.equal(await noteSignup(env, "bakery", () => Promise.reject(new Error("not asked"))), "not the first: no email");
  assert.equal(mails.length, 0);
  assert.equal(q(`SELECT pending FROM signup_mail WHERE company_id = 'bakery'`)[0].pending, 0);
  assert.equal(await retrySignupFirsts(env), 0);
  assert.equal(mails.length, 0);
  const src = readFileSync(join(ROOT, "src/platform/signup-mail.ts"), "utf8") + readFileSync(join(ROOT, "src/worker.ts"), "utf8");
  assert.doesNotMatch(src, /sendSignupSummaries|new sign-ups? in /, "no daily summary left");
});

await test("a company that had sign-ups before these emails: no email, now or later", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "shop", () => Promise.resolve(12)), "had sign-ups before: no email");
  assert.equal(await noteSignup(env, "shop", one), "not the first: no email");
  assert.equal(await retrySignupFirsts(env), 0);
  assert.equal(mails.length, 0);
  assert.deepEqual(q(`SELECT pending, recount, first_at FROM signup_mail WHERE company_id = 'shop'`)[0], { pending: 0, recount: 0, first_at: null });
});

company("retry", "ann", "Retry Co");
company("flaky", "ann", "Flaky Co");

await test("counting fails: no \"first\" on a guess; the next hour asks the company again and then it goes, with the ones meanwhile", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "retry", () => Promise.reject(new Error("D1 down"))), "not counted: again next hour");
  assert.equal(await noteSignup(env, "retry", () => Promise.reject(new Error("not asked"))), "counted: for the first email", "a second one meanwhile is counted");
  assert.equal(mails.length, 0);
  recount = () => Promise.reject(new Error("still down"));
  assert.equal(await retrySignupFirsts(env), 1);
  assert.equal(mails.length, 0, "still not counted: still nothing");
  recount = () => Promise.resolve(2);
  await retrySignupFirsts(env);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].body.subject, "You got your first sign-ups");
  assert.match(mails[0].body.text, /^2 people signed up on Retry Co's website: your first sign-ups\./);
  assert.equal(await retrySignupFirsts(env), 0, "done");
  assert.equal(await noteSignup(env, "retry", one), "not the first: no email");
  assert.equal(mails.length, 1);
});

await test("a send that fails: the first is tried again the next hour, once", async () => {
  mails = [];
  failing = 1;
  assert.match(await noteSignup(env, "flaky", one), /^first: failed/);
  assert.equal(q(`SELECT recount, pending FROM signup_mail WHERE company_id = 'flaky'`)[0].recount, 1);
  recount = () => Promise.resolve(1);
  await retrySignupFirsts(env);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].body.subject, "You got your first sign-up");
  await noteSignup(env, "flaky", one);
  assert.equal(await retrySignupFirsts(env), 0);
  assert.equal(mails.length, 1);
});

company("waits", "ann", "Waits Co");

await test("an owner who stopped them before 24 Dec while a retry waited: the hourly retry sends nothing", async () => {
  mails = [];
  assert.equal(await noteSignup(env, "waits", () => Promise.reject(new Error("D1 down"))), "not counted: again next hour");
  run(`UPDATE signup_mail SET off_by = 'ann' WHERE company_id = 'waits'`);
  recount = () => Promise.resolve(1);
  await retrySignupFirsts(env);
  assert.equal(mails.length, 0);
  assert.equal(await retrySignupFirsts(env), 0, "and it isn't tried again");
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

await test("the stop link of older emails: GET, HEAD and a mail app's one-click POST say they have ended and change nothing; forged: 404", async () => {
  const stop = await stopUrl(SECRET, { id: "bakery", user_id: "ann" }, BRANDS.openpolsia);
  const before = q(`SELECT * FROM signup_mail WHERE company_id = 'bakery'`);
  const page = await (await open(stop)).text();
  assert.match(page, /These emails have ended/);
  assert.match(page, /only about a company&#39;s first sign-up|only about a company's first sign-up/);
  assert.match(page, /Sample Bakery/);
  assert.doesNotMatch(page, /<form/);
  assert.equal((await open(stop, { method: "HEAD" })).status, 200);
  const post = await open(stop, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(post.status, 200);
  assert.match(await post.text(), /These emails have ended/);
  assert.equal((await open(stop.replace(/.$/, (c) => (c === "A" ? "B" : "A")), { method: "POST" })).status, 404);
  assert.deepEqual(q(`SELECT * FROM signup_mail WHERE company_id = 'bakery'`), before);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE action = 'company.signupMail'`)[0].n, 0);
});

await test("updateCompany signupMail: still in the schema (the store freeze), a no-op that says so; no switch, no route on the page", async () => {
  const tool = readFileSync(join(ROOT, "src/mcp/tools/company.ts"), "utf8");
  assert.match(tool, /signupMail: z\s*\.boolean\(\)/, "the parameter stays until the freeze ends");
  assert.match(tool, /if \(signupMail !== undefined\) \{[\s\S]{0,300}return \{ updated: false, note: SIGNUP_MAIL_ENDED \}/);
  assert.match(SIGNUP_MAIL_ENDED, /only about the company's first sign-up; their daily ideas report/);
  const r = await open(`${ORIGIN}/api/company/bakery/signup-mail`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ on: true }) });
  assert.notEqual(r.status, 200, "the page's switch is gone");
  assert.doesNotMatch(readFileSync(join(ROOT, "src/platform/pages/account-pages.ts"), "utf8"), /Email me about sign-ups/);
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
