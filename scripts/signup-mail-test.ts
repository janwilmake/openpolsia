// Checks that founders get no email about sign-ups (Jan, 24 Dec 2026), and
// for the links in the "You got your first sign-up" emails sent 16-24 Dec
// (src/platform/signup-mail.ts): node scripts/check.mjs signup-mail. The
// real worker with D1 on Node's SQLite (every migration, in order), Resend
// faked. One case per test:
// - a live sign-up is saved (a static form, also the old builders' forms,
//   and a worker app) and starts the founder's sign-up routine, nothing else:
//   no email, no count, no hourly retry;
// - the stop link: they have ended, nothing changes; forged: 404;
// - the next link: their AI with the message, no AI: the connect page;
// - updateCompany signupMail: still in the frozen schema, a no-op.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import * as signupMail from "../src/platform/signup-mail";
import { SIGNUP_MAIL_ENDED, nextUrl, stopUrl } from "../src/platform/signup-mail";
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
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url !== "https://api.resend.com/emails") throw new Error("no network in checks: " + url);
  mails.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
  return Response.json({ id: "re_" + mails.length });
}) as typeof fetch;
const env: any = { DB, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x" };
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const open = (url: string, init: RequestInit = {}) => {
  const req = new Request(url, { redirect: "manual", ...init });
  req.headers.set("user-agent", BROWSER);
  return worker.fetch(req, env, ctx);
};

user("ann", "ann@owner.example");
user("bob", "bob@owner.example", { ai: false });
user("cy", "cy@owner.example", { verified: 0 });
company("bakery", "ann", "Sample Bakery");
company("shop", "ann", "Old Shop");
company("bobco", "bob", "Bob Co");
company("cyco", "cy", "Cy Co");

await test("a live sign-up sends the founder nothing: no email, no count, no hourly retry; it starts their sign-up routine", async () => {
  assert.deepEqual(Object.keys(signupMail).sort(), ["NEXT_PATH", "SIGNUP_MAIL_ENDED", "STOP_PATH", "handleSignupNext", "handleSignupStop", "nextUrl", "stopUrl"], "only the old emails' links are left");
  const doSrc = readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8");
  const onSignup = doSrc.match(/onSignup: \(app, env\) => \{([\s\S]*?)\n {6}\},/)![1];
  assert.match(onSignup, /if \(env !== "production"\) return;\s*this\.routineEvent\("signup"/, "live sign-ups: the founder's routine");
  assert.doesNotMatch(onSignup, /signupMail|noteSignup|waitUntil/);
  assert.doesNotMatch(doSrc, /signupMailRetry|noteSignup|liveSignupTotal/);
  const rest = ["src/worker.ts", "src/late-part.ts", "src/platform/caps.ts"].map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n");
  assert.doesNotMatch(rest, /retrySignupFirsts|sendSignupSummaries|noteSignup|signup_mail/);
  assert.equal(mails.length, 0, "the checks sent no email");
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
  assert.match(page, /email you about Sample Bakery(&#39;|')s sign-ups any more/);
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
  assert.match(SIGNUP_MAIL_ENDED, /don't email the founder about sign-ups any more; their daily ideas tell them/);
  const r = await open(`${ORIGIN}/api/company/bakery/signup-mail`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ on: true }) });
  assert.notEqual(r.status, 200, "the page's switch is gone");
  assert.doesNotMatch(readFileSync(join(ROOT, "src/platform/pages/account-pages.ts"), "utf8"), /Email me about sign-ups/);
});

await test("sign-ups are still saved and still reach the routine: a static form (also an old builder's form at /signup?f=old) and a worker app alike", async () => {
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
