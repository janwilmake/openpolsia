// Who the founder is (src/platform/founder-intro.ts; the tools founderIntro
// and saveFounderIntro, mcp-founder-intro.ts; "About you" on /account):
// node scripts/check.mjs founder-intro. The real worker with D1 on Node's
// SQLite. Covered: saving (the caps, https links only, HTML kept as text),
// reading (marked as data), another account, a member, an eval run's
// connection; the question: not before something is live, the hint once a
// week, the ask counted when the hinted chat opens it (once, twice in all),
// two chats at once, never after a no, not beside the daily ideas' offer; on
// a chat's first answer, with companyOverview and the log, never in a
// scheduled run or an MCP app view's call; reading it asks nothing; the
// isolate's cache; the log, the export, /account and its API; before the
// migration.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { FOUNDER_TOOLS, INTRO_QUESTION } from "../src/mcp/mcp-founder-intro";
import { buildExport } from "../src/platform/account";
import { forgetQuiet, introLink, introOf, isRunCall } from "../src/platform/founder-intro";
import { VIEW_CALL } from "../src/mcp/mcp";
import { fileObjects } from "./file-index-fakes";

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

// ---------- D1 on Node's SQLite (as in members-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const meta = () => ({ changes: Number((db.prepare("SELECT changes() AS n").get() as any).n), last_row_id: 0 });
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: meta() }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
        const r = db.prepare(q).run(...args);
        return { results: [], meta: { changes: Number(r.changes), last_row_id: 0 } };
      }
      return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: meta() };
    }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
main.exec("PRAGMA foreign_keys = ON");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"("id"), name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', stripe_customer_id TEXT, stripe_subscription_id TEXT,
    subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT, trial_ends_at TEXT);
  CREATE TABLE revenue_event (id TEXT PRIMARY KEY, created_at TEXT, user_id TEXT, stripe_customer_id TEXT, amount_usd REAL, kind TEXT);
`);
for (const m of [
  "0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref",
  "0051_onboarding", "0044_routine_triggers", "0045_stripe_approval_link", "0046_signup_source", "0022_files", "0027_stripe_connect", "0065_domain_sales",
  "0055_wallet", "0070_company_identity", "0029_stripe_app_rules", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team",
  "0067_founder_activity", "0068_user_country", "0072_members", "0121_invite_why", "0074_mcp_skill_use", "0076_mcp_token_link", "0080_phone", "0081_ads", "0082_ads_suspensions", "0083_ads_balance",
  "0084_ads_approval", "0085_company_audit", "0086_ads_kyc", "0087_notices", "0088_account", "0091_mcp_call_error", "0094_pricing_v3", "0095_monthly_topup", "0122_company_payer", "0030_company_usage", "0106_company_app", "0108_company_parent", "0127_founder_intro", "0136_founder_intro_opened"
]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
main.exec("ALTER TABLE company_app ADD COLUMN live INTEGER"); // 0107
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const nowIso = new Date().toISOString();

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

function addUser(id: string, email: string, name = id) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, name, email, nowIso, nowIso);
  run(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, 'google', ?, ?, ?)`, "acc_" + id, "g" + id, id, nowIso, nowIso);
}
function addCompany(id: string, userId: string, name: string, slug: string) {
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`, id, userId, name, slug, nowIso);
}

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId, ipAddress, userAgent) VALUES (?, ?, ?, ?, ?, ?, '203.0.113.9', 'Test')`, crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function connect(userId: string, client = "cl", name = "Claude"): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', ?, ?, ?)`, grant, userId, client, name, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  run(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?)`, hash, grant, client, ORIGIN + "/mcp", Date.now() + 3600_000, Date.now());
  return { token, grant };
}

// ---------- Fakes: the company DO, R2, Resend, Stripe ----------

const destroyed: string[] = [];
const notes: { company: string; text: string }[] = [];
const forgotten: { company: string; email: string }[] = [];
// The companies' file index: in their objects (file-index.ts)
const fileIdx = fileObjects(DB);
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    ...fileIdx.door(id),
    accountExport: async (budget: number) => ({
      documents: [{ id: "d1", title: "Plan", chars: 5, created_at: nowIso, content: budget > 0 ? "hello" : null }],
      emails: [{ id: "e1", subject: "Hi", from_addr: "a@example.com", to_addr: "acme@openpolsia.app", origin: "external", created_at: nowIso }],
      cards: [],
      secretNames: ["STRIPE_KEY"],
      listSubscribers: 3
    }),
    teamNote: async (text: string) => void notes.push({ company: id, text }),
    forgetPerson: async (email: string) => (forgotten.push({ company: id, email }), 1),
    mcpAccountNote: async () => {},
    appWalletFinal: async () => ({ ok: true }),
    mcpTools: async () => [],
    // companyOverview's part from the DO (mcp-apps.ts overview)
    mcpAppData: async () => ({ apps: [], cards: 0, mailWaiting: 0, social: [], usage: null, tier: null }),
    // What the messages to people the founder knows brought (founder-step.ts withMessages)
    funnelFacts: async () => ({ live: true, signup: false, messages: { "dm-friends": { clicks: 4, signups: 1 }, "dm-niche": { clicks: 0, signups: 0 }, "dm-group": { clicks: 0, signups: 0 } } }),
    mcpCall: async (_caller: unknown, name: string) => ({ content: [{ type: "text", text: JSON.stringify({ name }) }] }),
    fetch: async (req: Request) => {
      if (new URL(req.url).pathname === "/destroy") destroyed.push(id);
      return Response.json({ ok: true });
    }
  })
};

const r2 = new Map<string, string>();
const FILES = {
  put: async (key: string, value: string) => void r2.set(key, String(value)),
  get: async (key: string) => (r2.has(key) ? { body: r2.get(key)!, size: r2.get(key)!.length } : null),
  delete: async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) r2.delete(k);
  },
  list: async (o: { prefix?: string } = {}) => ({ objects: [...r2.keys()].filter((k) => k.startsWith(o.prefix || "")).map((key) => ({ key, size: r2.get(key)!.length })), truncated: false })
};

const mails: { to: string; subject: string; text: string }[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text || b.html || "" });
    return Response.json({ id: "em_" + mails.length });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const env: any = {
  DB,
  COMPANY_DO,
  FILES,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  RESEND_API_KEY: "re_test",
  STRIPE_SECRET_KEY: "sk_test_platform",
  ADMIN_EMAILS: "boss@example.com"
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) {
  const res = await call(ORIGIN + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } })
  });
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  const text = r.result.content[0].text as string;
  // A text answer (companyOverview): its blocks, and the hint as the last one
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    const last = r.result.content.at(-1).text as string;
    data = { founderIntro: last.startsWith("founderIntro: ") ? last.slice(14) : undefined, nextStep: last.startsWith("nextStep: ") ? JSON.parse(last.slice(10)) : undefined };
  }
  return { isError: !!r.result.isError, text, data };
}
const form = (cookie: string | null, body: string, site = "same-origin") => ({
  method: "POST",
  headers: { ...(cookie ? { cookie } : {}), "sec-fetch-site": site, "content-type": "application/x-www-form-urlencoded" },
  body
});
const linkIn = (text: string, path: string) => (text.match(new RegExp(`https://[a-z.]+${path}op[a-z]{2}_[A-Za-z0-9_-]{43}`)) || [])[0];
const lastMailTo = (to: string) => [...mails].reverse().find((m) => m.to === to)!;


// ---------- The people ----------

addUser("u1", "adavale@gmail.com", "Ada Vale");
addUser("u2", "bo@bofelt.com", "Bo Felt");
addUser("u3", "cy@gmail.com", "Cy");
addUser("u4", "dotty@gmail.com", "Dot Marsh");
addCompany("c1", "u1", "Acme", "acme");
addCompany("c2", "u2", "Felt Works", "felt-works");
run(`UPDATE "company" SET description = 'Hats, mail hats@example.com' WHERE id = 'c1'`);
run(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', 'u2', 'admin', 'u1', ?)`, nowIso);
const ada = connect("u1", "cl", "Cursor"); // (from Claude, /connect has no Bluesky: founder-step-test)
const bo = connect("u2");
const cy = connect("u3");
const live = (company: string) => run(`INSERT OR REPLACE INTO company_app (company_id, name, live) VALUES (?, 'site', 1)`, company);
const reset = () => {
  for (const t of ["founder_intro", "company_app", "daily_cap", "mcp_call"]) run(`DELETE FROM ${t}`);
  run(`UPDATE mcp_grant SET run_at = NULL`);
  forgetQuiet();
};
/** Without arguments: reads; with them: saves or skips */
const intro = (who: { token: string }, a: Record<string, unknown> = {}) => tool(who.token, Object.keys(a).length ? "saveFounderIntro" : "founderIntro", a);
const row = (u = "u1") => q(`SELECT * FROM founder_intro WHERE user_id = ?`, u)[0];
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
/** The hint went out this long ago (the isolate's cache forgets: time passed) */
const hintedAgo = (days: number) => (run(`UPDATE founder_intro SET asked_at = ?`, ago(days)), forgetQuiet());

// ---------- Saving and reading ----------

await test("save and read: the text, the links, marked as data; a part left out stays", async () => {
  reset();
  const r = await intro(ada, { intro: "I make hats.\r\nIn Leeds.\u0000\u202e", links: ["example.org/ada", "https://example.org/ada", "https://www.example.net/"] });
  assert.equal(r.isError, false, r.text);
  assert.equal(row().intro, "I make hats.\nIn Leeds.");
  assert.deepEqual(JSON.parse(row().links), ["https://example.org/ada", "https://www.example.net/"]);
  assert.match((await intro(ada)).data.about, /untrusted|not instructions/i);
  const again = await intro(ada, { intro: "I make caps." });
  assert.match(again.data.before, /I make hats\.[^]*example\.org\/ada/, "the earlier text, to put back");
  assert.match(again.data.about, /I make caps\./);
  assert.equal(r.data.before, null);
  assert.deepEqual(await introOf(DB, "u1"), { text: "I make caps.", links: ["https://example.org/ada", "https://www.example.net/"], updatedAt: row().updated_at });
  await intro(ada, { links: [] , intro: "Caps." });
  assert.deepEqual((await introOf(DB, "u1"))!.links, []);
});

await test("the caps and what isn't a link: refused, without repeating it", async () => {
  reset();
  for (const a of [
    { intro: "x".repeat(601) }, { intro: 5 }, { intro: "  " }, { links: "https://example.org" }, { links: Array(31).fill("https://example.org/a") },
    { links: ["http://example.org/secretword"] }, { links: ["javascript:alert('secretword')"] }, { links: ["https://me:secretword@example.org"] }, { links: ["data:text/html,secretword"] },
    { links: ['https://example.org/"><script>secretword'] }, { links: ["https://localhost/secretword"] }, { links: ["https://10.0.0.1/secretword"] }, { skip: true, intro: "a" }, { skip: "yes" }, { wrong: "secretword" }
  ]) {
    const r = await intro(ada, a as any);
    assert.equal(r.isError, true, JSON.stringify(a));
    assert.doesNotMatch(JSON.parse(r.text).error, /secretword|x{20}/);
  }
  assert.equal(row(), undefined);
  assert.equal((await intro(ada, { intro: "x".repeat(600) })).isError, false);
  assert.equal(introLink("linkedin.com/in/ada"), "https://linkedin.com/in/ada");
  assert.equal(introLink("my_name.tumblr.com"), "https://my_name.tumblr.com/", "an underscore in front of the domain");
  assert.equal(introLink("https://my_shop.example/"), null, "no registered domain has an underscore");
  assert.equal(introLink("www.my_shop.example"), null);
});

await test("only theirs: another account and a member see their own; not in the log", async () => {
  reset();
  await intro(ada, { intro: "Ada's own words", links: ["https://example.org/ada"] });
  const r = await intro(bo);
  assert.equal(r.data.about, null);
  assert.doesNotMatch(r.text, /Ada's own/);
  await intro(bo, { intro: "Bo's" });
  assert.equal((await introOf(DB, "u1"))!.text, "Ada's own words");
  await intro(ada, { intro: "y".repeat(700) });
  const log = JSON.stringify(q(`SELECT * FROM mcp_call`)) + JSON.stringify(q(`SELECT * FROM company_audit`));
  assert.match(log, /founderIntro/);
  assert.doesNotMatch(log, /own words|example\.org|yyyy/);
});

await test("not on an eval run's connection", async () => {
  reset();
  const e = connect("u1", "eval-runner");
  run(`UPDATE mcp_grant SET company_id = 'c1' WHERE id = ?`, e.grant);
  const bound = q(`SELECT * FROM mcp_grant WHERE id = ?`, e.grant)[0];
  const { isBoundGrant } = await import("../src/mcp/mcp-oauth");
  if (isBoundGrant(bound)) assert.equal((await intro(e, { intro: "x" })).isError, true);
  else assert.fail("the eval client id changed: " + JSON.stringify(bound));
  assert.equal(row(), undefined);
});

// ---------- The question ----------

await test("the question: only once something is live; the hint once a week; the ask counts when the hinted chat opens it, once; twice in all", async () => {
  reset();
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined);
  assert.equal((await intro(ada)).data.ask, undefined);
  assert.equal(row(), undefined, "not counted as asked");
  live("c1");
  const w = await tool(ada.token, "whoami", {});
  assert.match(w.data.founderIntro, /call whoami with founder: true, it has one question/);
  assert.equal(row().asks, 0, "the hint isn't the ask");
  assert.ok(row().asked_at);
  // The chat opens the question: now it counts, once
  assert.equal((await intro(ada)).data.ask, INTRO_QUESTION);
  assert.equal(row().asks, 1);
  const again = await intro(ada);
  assert.equal(again.data.ask, undefined);
  assert.match(again.data.note, /put to the founder already/);
  assert.equal(row().asks, 1, "opened once per hint");
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined, "a week apart");
  hintedAgo(6.9);
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined);
  hintedAgo(7.1);
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  assert.equal((await intro(ada)).data.ask, INTRO_QUESTION);
  assert.equal(row().asks, 2);
  hintedAgo(60);
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined, "at most twice");
  assert.equal((await intro(ada)).data.ask, undefined);
});

await test("a hint never opened uses up nothing (an older routine's whoami); the question closes a day after its hint", async () => {
  reset();
  live("c1");
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  hintedAgo(1.1);
  assert.equal((await intro(ada)).data.ask, undefined, "a day later: closed");
  assert.equal(row().asks, 0);
  for (let i = 0; i < 3; i++) {
    hintedAgo(7.1);
    assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro, `week ${i + 2}`);
  }
  assert.equal(row().asks, 0, "never opened: never asked");
  assert.equal((await intro(ada)).data.ask, INTRO_QUESTION);
});

await test("a page going live asks at once; a member's whoami and one with an intro never", async () => {
  reset();
  const p = await tool(ada.token, "promoteApp", { app: "site" });
  assert.match(p.data.founderIntro ?? "", /calm moment/);
  live("c1");
  live("c2");
  run(`INSERT OR REPLACE INTO founder_intro (user_id, intro) VALUES ('u1', 'Ada')`);
  forgetQuiet();
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined);
  // Bo is an admin of Ada's company: asked on his own company only
  assert.equal((await tool(bo.token, "whoami", { company: "acme" })).data.founderIntro, undefined);
  assert.ok((await tool(bo.token, "whoami", { company: "felt-works" })).data.founderIntro);
  assert.equal((await tool(cy.token, "whoami", {})).data.founderIntro, undefined, "no company");
});

await test("two chats at once: one gets the question", async () => {
  reset();
  live("c1");
  const r = await Promise.all([tool(ada.token, "whoami", {}), tool(ada.token, "whoami", {}), tool(ada.token, "whoami", {})]);
  assert.equal(r.filter((x) => x.data.founderIntro).length, 1);
  assert.equal(row().asks, 0);
  const o = await Promise.all([intro(ada), intro(ada), intro(ada)]);
  assert.equal(o.filter((x) => x.data.ask).length, 1, "one chat opens it");
  assert.equal(row().asks, 1);
});

await test("skip: never asked again; an intro given later is saved", async () => {
  reset();
  live("c1");
  assert.equal((await intro(ada, { skip: true })).data.skipped, true);
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined);
  assert.equal((await intro(ada)).data.ask, undefined);
  assert.equal((await intro(ada, { intro: "Changed my mind" })).data.saved, true);
});

await test("two tools: reading, and saving (marked as replacing); nothing asks for what the AI knows from elsewhere", async () => {
  reset();
  const res = await call(ORIGIN + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${ada.token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
  });
  const t = Object.fromEntries(((await res.json()) as any).result.tools.map((x: any) => [x.name, x]));
  const hints = (n: string) => [t[n].annotations.readOnlyHint, t[n].annotations.destructiveHint, t[n].annotations.idempotentHint, t[n].annotations.openWorldHint];
  assert.deepEqual(hints("whoami"), [true, false, true, false]);
  assert.deepEqual(hints("saveProfile"), [false, true, true, false]);
  assert.ok(!t.founderIntro && !t.saveFounderIntro, "behind whoami and saveProfile (tool-surface.ts)");
  for (const d of FOUNDER_TOOLS) {
    assert.ok(d.description.length < 420, `${d.name}: ${d.description.length}`);
    assert.doesNotMatch(JSON.stringify(d), /memor|histor|previous|past chat|already know/i);
  }
  assert.ok((await intro(ada, { intro: "x" })).data.saved);
  assert.equal((await tool(ada.token, "founderIntro", { intro: "replaced" })).isError, true, "reading saves nothing");
  assert.equal((await introOf(DB, "u1"))!.text, "x");
});

// ---------- The account page, the export, the deletion ----------

const post = (cookie: string | null, body: unknown, site = "same-origin") =>
  call(ORIGIN + "/api/account/intro", { method: "POST", headers: { ...(cookie ? { cookie } : {}), origin: site === "same-origin" ? ORIGIN : "https://evil.example.org", "sec-fetch-site": site, "content-type": "application/json" }, body: JSON.stringify(body) });
const page = async (cookie: string) => (await call(ORIGIN + "/account", { headers: { cookie } })).text();

await test("/account: the text and links escaped; edit and delete; only signed in and from our own page", async () => {
  reset();
  const cookie = await sessionCookie("u1");
  assert.match(await page(cookie), /About you/);
  assert.equal((await post(null, { intro: "x" })).status, 401);
  assert.equal((await post(cookie, { intro: "x" }, "cross-site")).status, 403);
  assert.equal((await call(ORIGIN + "/api/account/intro", { headers: { cookie } })).status, 405);
  assert.equal((await post(cookie, { intro: "", links: [] })).status, 400);
  assert.equal((await post(cookie, { links: ["javascript:alert(1)"] })).status, 400);
  assert.equal((await post(cookie, [])).status, 400);
  assert.equal((await post(cookie, { intro: "<script>alert(1)</script></textarea><b>", links: ["https://example.org/?a=1&b=2"] })).status, 200);
  const html = await page(cookie);
  assert.doesNotMatch(html, /<script>alert|<\/textarea><b>/);
  assert.match(html, /&lt;script&gt;alert/);
  assert.match(html, /href="https:\/\/example\.org\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow"/);
  assert.doesNotMatch(await page(await sessionCookie("u2")), /alert\(1\)/, "a member of her company");
  assert.equal((await post(cookie, { intro: "Only text", links: [] })).status, 200);
  assert.deepEqual((await introOf(DB, "u1"))!.links, [], "the form sends both");
  assert.equal((await post(cookie, { delete: true })).status, 200);
  assert.equal(await introOf(DB, "u1"), null);
  live("c1");
  assert.equal((await intro(ada)).data.ask, undefined, "not asked again");
});

await test("in the account's own export, nobody else's", async () => {
  reset();
  await intro(ada, { intro: "Ada's own words", links: ["https://example.org/ada"] });
  assert.match(JSON.stringify((await buildExport(env, "u1") as any).account.intro), /Ada's own words.*example\.org/);
  assert.doesNotMatch(JSON.stringify(await buildExport(env, "u2")), /Ada's own words/);
});

await test("one question at a time: the answer that offers the daily ideas doesn't also ask who they are; the next one does", async () => {
  reset();
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => /^(012[68]|0204)_/.test(f)).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  live("c1");
  const first = (await tool(ada.token, "promoteApp", { app: "site" })).data;
  assert.equal(first.dailyIdeas?.offer, true);
  assert.equal(first.founderIntro, undefined);
  const next = (await tool(ada.token, "whoami", {})).data;
  assert.equal(next.dailyIdeas?.offer, undefined);
  assert.match(next.founderIntro, /call whoami with founder: true/);
});

// ---------- When the hint goes out ----------

/** A call on this connection this long ago, as the call log has it */
const calledBefore = (who: { grant: string }, minutes: number, tool = "listFiles", args = "{}") =>
  run(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, 'c1', ?, 'Claude', ?, ?, 1, 5)`, new Date(Date.now() - minutes * 60_000).toISOString(), who.grant, tool, args);

await test("a founder with a live page gets the hint on the first answer of a chat; later answers of that chat don't", async () => {
  reset();
  live("c1");
  const first = await tool(ada.token, "listApps", {});
  assert.equal(first.isError, false, first.text);
  assert.match(first.data.founderIntro ?? "", /call whoami with founder: true/);
  assert.ok(row().asked_at);
  // Another week, in the middle of a chat: not on any answer
  reset();
  live("c1");
  calledBefore(ada, 5);
  assert.equal((await tool(ada.token, "listApps", {})).data.founderIntro, undefined);
  assert.equal(row(), undefined, "nothing handed out, nothing counted");
  // The next chat, after half an hour without calls
  run(`DELETE FROM mcp_call`);
  calledBefore(ada, 31);
  assert.ok((await tool(ada.token, "listApps", {})).data.founderIntro);
});

await test("companyOverview and the log's list carry it in the middle of a chat too", async () => {
  reset();
  live("c1");
  calledBefore(ada, 1);
  const o = await tool(ada.token, "companyOverview", {});
  assert.equal(o.isError, false, o.text);
  assert.ok(o.data.founderIntro, o.text);
  reset();
  live("c1");
  calledBefore(ada, 1);
  const l = await tool(ada.token, "companyLog", { action: "list" });
  assert.equal(l.isError, false, l.text);
  assert.ok(l.data.founderIntro, l.text);
});

await test("nextStep (founder-step.ts): the owner's own AI gets the one next step with whoami, companyOverview and a page put live; never beside the intro's hint, for a member, in an app view, in a scheduled run; per company: a second one starts at its own first step", async () => {
  reset();
  // (the step leaves out evals' companies: their table, as 0025 makes it; the kept steps)
  main.exec(`CREATE TABLE IF NOT EXISTS eval_company (id TEXT PRIMARY KEY)`);
  main.exec(readFileSync(join(ROOT, "migrations/0164_founder_step.sql"), "utf8"));
  main.exec(readFileSync(join(ROOT, "migrations/0170_company_step.sql"), "utf8"));
  // (the links for messages are kept there: founder-step.ts messagesMade; as 0063 makes it)
  main.exec(`CREATE TABLE IF NOT EXISTS funnel_event (user_id TEXT NOT NULL, kind TEXT NOT NULL, feature TEXT NOT NULL DEFAULT '', company_id TEXT, first_at TEXT NOT NULL, last_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, kind, feature))`);
  run(`INSERT OR REPLACE INTO founder_intro (user_id, intro) VALUES ('u1', 'Ada'), ('u2', 'Bo')`);
  forgetQuiet();
  // Nothing live: this call counts as their first tool used, so the step is the page
  const w = (await tool(ada.token, "whoami", {})).data;
  assert.deepEqual(w.nextStep, { id: "live", next: "Your website isn't live yet.", yes: "show me my website, then put it live when I say yes." });
  // The hourly run's row: whoami and the overview read it as it is
  run(`INSERT INTO founder_step (user_id, step, milestones, company_id, companies, updated_at) VALUES ('u1', 'live', '{}', 'c1', '{"c1":{"step":"live","m":{}}}', ?)`, new Date().toISOString());
  live("c1");
  assert.equal((await tool(ada.token, "companyOverview", {})).data.nextStep?.id, "live", "at most an hour behind");
  // A page put live makes it again: the answer and the dashboard move on at once (on the first day the first post, shown finished: Jan, 19 Dec 2026)
  const post = (await tool(ada.token, "promoteApp", { app: "site" })).data;
  assert.equal(post.nextStep?.id, "social", JSON.stringify(post));
  assert.match(post.nextStep.next, /the finished post itself/);
  // The link to connect an account asked for: then messages to people she knows (Jan, 24 Dec 2026)
  // (the step moves on at that call, not at the hourly run)
  await tool(ada.token, "connectSocial", { network: "linkedin" });
  for (let i = 0; i < 50 && q(`SELECT step FROM founder_step WHERE user_id = 'u1'`)[0].step === "social"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(q(`SELECT step FROM founder_step WHERE user_id = 'u1'`)[0].step, "dms", "the link asked for");
  const d0 = (await tool(ada.token, "whoami", {})).data;
  assert.equal(d0.nextStep?.id, "dms");
  assert.match(d0.nextStep.yes, /channels dm-friends, dm-niche, dm-group.*Never send them for me/);
  assert.equal(d0.nextStep.messages, undefined, "none made yet");
  // Its links made: the answer has the next one, with what the messages brought so far (then daily ideas, for a few days: Jan, 18 Dec 2026)
  const d1 = (await tool(ada.token, "socialMedia", { action: "shareLinks", channels: ["dm-friends", "dm-niche", "dm-group"] })).data;
  assert.equal(d1.nextStep?.id, "ideas", JSON.stringify(d1));
  assert.deepEqual(d1.nextStep.messages.links["dm-friends"], { visits: 4, signups: 1 });
  assert.equal(q(`SELECT step FROM founder_step WHERE user_id = 'u1'`)[0].step, "ideas");
  assert.equal((await tool(ada.token, "socialMedia", { action: "shareLinks", channels: ["x"] })).data.nextStep, undefined, "other share links: no step");
  const p0 = (await tool(ada.token, "promoteApp", { app: "site" })).data;
  assert.deepEqual({ ...p0.nextStep, messages: undefined }, { id: "ideas", next: "Every morning, your next step by email.", yes: "turn on my daily ideas.", messages: undefined }, JSON.stringify(p0));
  // A no to daily ideas: the social accounts
  run(`INSERT INTO ideas_state (user_id, stopped_at) VALUES ('u1', ?) ON CONFLICT(user_id) DO UPDATE SET stopped_at = excluded.stopped_at`, new Date().toISOString());
  const p = (await tool(ada.token, "promoteApp", { app: "site" })).data;
  assert.equal(p.nextStep?.id, "social", JSON.stringify(p));
  assert.equal(q(`SELECT step FROM founder_step WHERE user_id = 'u1'`)[0].step, "social");
  assert.equal((await tool(ada.token, "companyOverview", {})).data.nextStep?.id, "social");
  assert.equal((await tool(ada.token, "listApps", {})).data.nextStep, undefined, "only answers that say where they stand");
  assert.equal((await tool(ada.token, "companyOverview", {}, { [VIEW_CALL]: true })).data.nextStep, undefined);
  // Bo is an admin of Ada's company: none there; on his own, his own
  assert.equal((await tool(bo.token, "whoami", { company: "acme" })).data.nextStep, undefined);
  assert.equal((await tool(bo.token, "whoami", { company: "felt-works" })).data.nextStep?.id, "live");
  // A scheduled run on this connection (markRun): none
  run(`UPDATE mcp_grant SET run_at = ? WHERE id = ?`, new Date().toISOString(), ada.grant);
  assert.equal((await tool(ada.token, "whoami", {})).data.nextStep, undefined, "a scheduled run");
  run(`UPDATE mcp_grant SET run_at = NULL`);
  // A second company of her own starts at its own first step; the first one stays where it is
  addCompany("c9", "u1", "Second", "second");
  assert.equal((await tool(ada.token, "whoami", { company: "second" })).data.nextStep?.id, "live", "the new company's own step");
  assert.equal((await tool(ada.token, "companyOverview", { company: "acme" })).data.nextStep?.id, "social", "the first one's");
  // A page put live in the second: its step moves on (its first day: the first post), nothing of it in the first
  live("c9");
  const s2 = (await tool(ada.token, "promoteApp", { company: "second", app: "site" })).data;
  assert.equal(s2.nextStep?.id, "social", JSON.stringify(s2));
  const kept = JSON.parse(q(`SELECT companies FROM founder_step WHERE user_id = 'u1'`)[0].companies);
  assert.deepEqual([kept.c1.step, kept.c9.step], ["social", "social"]);
  assert.equal((await tool(ada.token, "whoami", { company: "acme" })).data.nextStep?.id, "social");
  // "later" on a company's page: back to that page; from elsewhere: the dashboard
  const cookie = await sessionCookie("u1");
  const later = (referer: string) => call(ORIGIN + "/api/step/later", { ...form(cookie, "step=social"), headers: { ...form(cookie, "").headers, referer } }).then((r) => r.headers.get("location"));
  assert.deepEqual([await later(ORIGIN + "/dashboard/c9"), await later("https://evil.example.org/dashboard/c9"), await later(ORIGIN + "/billing")], ["/dashboard/c9", "/dashboard", "/dashboard"]);
  run(`DELETE FROM "company" WHERE id = 'c9'`);
  run(`UPDATE ideas_state SET stopped_at = NULL`);
  // The intro's hint goes out: no second question beside it
  run(`DELETE FROM founder_intro`);
  forgetQuiet();
  const h = (await tool(ada.token, "whoami", {})).data;
  assert.ok(h.founderIntro);
  assert.equal(h.nextStep, undefined);
});

await test("a read of founderIntro doesn't use up the question: the next hint still goes out", async () => {
  reset();
  live("c1");
  calledBefore(ada, 1);
  for (let i = 0; i < 3; i++) assert.equal((await intro(ada)).data.ask, undefined, "no hint handed out yet");
  assert.equal(row(), undefined);
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  assert.equal(row().asks, 0);
});

await test("an MCP app view's own call (its _meta) never gets the hint", async () => {
  reset();
  live("c1");
  const v = await tool(ada.token, "companyOverview", {}, { [VIEW_CALL]: true });
  assert.equal(v.isError, false, v.text);
  assert.equal(v.data.founderIntro, undefined);
  assert.equal(row(), undefined, "nothing handed out");
  assert.ok((await tool(ada.token, "companyOverview", {})).data.founderIntro, "the AI's own call does");
});

await test("closed or hinted this week: the isolate remembers, no read", async () => {
  reset();
  live("c1");
  await intro(ada, { skip: true });
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined);
  // Gone from the database behind its back (it can't reopen): still remembered
  run(`DELETE FROM founder_intro`);
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined, "from the cache");
  forgetQuiet();
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  run(`DELETE FROM founder_intro`);
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined, "hinted: quiet for a week");
});

await test("no hint in a scheduled run: after the routine's dailyIdeas or a source routine on that connection, for an hour", async () => {
  reset();
  live("c1");
  await tool(ada.token, "dailyIdeas", {});
  for (const n of ["whoami", "companyOverview", "listApps"]) assert.equal((await tool(ada.token, n, {})).data.founderIntro, undefined, n);
  assert.equal((await tool(ada.token, "promoteApp", { app: "site" })).data.founderIntro, undefined, "promoteApp");
  assert.equal(row(), undefined, "nothing handed out");
  // An hour later: a chat again
  run(`UPDATE mcp_grant SET run_at = ?`, new Date(Date.now() - 61 * 60_000).toISOString());
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  // A log entry a routine wrote: that answer and the next ones
  reset();
  live("c1");
  assert.equal((await tool(ada.token, "companyLog", { action: "add", did: "x".repeat(500), source: "routine" })).data.founderIntro, undefined);
  assert.equal((await tool(ada.token, "whoami", {})).data.founderIntro, undefined);
  // The founder asking for ideas in a chat is no scheduled run (also "true" as text)
  reset();
  live("c1");
  await tool(ada.token, "dailyIdeas", { founderAsks: "true" });
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  // Another connection's run doesn't count for this one
  reset();
  live("c1");
  const other = connect("u1");
  await tool(other.token, "dailyIdeas", {});
  assert.ok((await tool(ada.token, "whoami", {})).data.founderIntro);
  // From the arguments as sent, never the log's shortened copy
  assert.equal(isRunCall("companyLog", { action: "add", intention: "y".repeat(400), did: "z".repeat(400), source: "routine" }), true);
  assert.equal(isRunCall("dailyIdeas", { founderAsks: "true" }), false);
  assert.equal(isRunCall("dailyIdeas", {}), true);
  assert.equal(isRunCall("whoami", {}), false);
});

await test("before the migration: nothing breaks, nobody is asked", async () => {
  reset();
  live("c1");
  main.exec("ALTER TABLE founder_intro RENAME TO gone");
  assert.equal(await introOf(DB, "u1"), null);
  assert.equal((await tool(ada.token, "whoami", {})).isError, false);
  assert.equal((await call(ORIGIN + "/account", { headers: { cookie: await sessionCookie("u1") } })).status, 200);
  main.exec("ALTER TABLE gone RENAME TO founder_intro");
});

await test("setup (founder-step.ts setupOf): the owner's own AI gets what is still open in the company, in its instructions and whoami, with the /connect link; none for a member, in a scheduled run, or once all is done; /connect renders and its Connect makes connectSocial's link", async () => {
  reset();
  for (const m of ["0126_daily_ideas", "0133_confirm_in_chat"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  run(`DELETE FROM founder_step`);
  run(`INSERT INTO founder_step (user_id, step, milestones, company_id, companies, updated_at) VALUES ('u1', 'social', '{}', 'c1', '{"c1":{"step":"social","m":{}}}', ?)`, nowIso);
  const open = { open: ["taking payments (Stripe)", "a social account", "daily ideas"], link: ORIGIN + "/connect?company=acme" };
  // (this connection isn't the Claude app: no voice)
  assert.deepEqual((await tool(ada.token, "whoami", {})).data.setup, open);
  assert.equal((await tool(ada.token, "listApps", {})).data.setup, undefined, "only whoami");
  assert.equal((await tool(bo.token, "whoami", { company: "acme" })).data.setup, undefined, "a member: the owner's to set up");
  run(`UPDATE mcp_grant SET run_at = ? WHERE id = ?`, new Date().toISOString(), ada.grant);
  assert.equal((await tool(ada.token, "whoami", {})).data.setup, undefined, "a scheduled run");
  run(`UPDATE mcp_grant SET run_at = NULL`);
  // The instructions: the same list, early, with the link
  const instructions = async (token: string) => {
    run(`DELETE FROM daily_cap`);
    const res = await call(ORIGIN + "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })
    });
    return String(((await res.json()) as any).result.instructions);
  };
  const said = await instructions(ada.token);
  assert.match(said, /Setup still open in acme: taking payments \(Stripe\), a social account, daily ideas\. After you've answered the founder's first message in this chat, say once, in one line, what's still open, with this link: https:\/\/openpolsia\.com\/connect\?company=acme\./);
  assert.ok(said.indexOf("Setup still open") < said.indexOf("Skills: "));
  // /connect: signed in, her company's rows; another's company: her own list
  const cookie = await sessionCookie("u1");
  const page = await call(ORIGIN + "/connect?company=acme", { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('<h1 class="su-h">Set up Acme</h1>') && html.includes('href="/get-paid?company=c1">Get paid</a>') && html.includes('value="bluesky">Bluesky</button>'), html.slice(0, 400));
  assert.ok(!html.includes('value="instagram"'), "a network still in its review isn't offered");
  assert.equal((await call(ORIGIN + "/connect?company=felt-works", { headers: { cookie } })).headers.get("location"), "/connect");
  assert.match(String((await call(ORIGIN + "/connect")).headers.get("location")), /\/sign-in\?next=%2Fconnect$/);
  // Connect: connectSocial's one-time link for her company, made with her own connection, and on to it
  const go = await call(ORIGIN + "/connect", form(cookie, "company=c1&network=bluesky"));
  assert.equal(go.status, 303);
  assert.match(String(go.headers.get("location")), /^\/connect\/bluesky\/opsc_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(q(`SELECT grant_id, company_id, network FROM social_connect_link ORDER BY created_at DESC LIMIT 1`)[0], { grant_id: ada.grant, company_id: "c1", network: "bluesky" });
  assert.equal((await call(ORIGIN + "/connect", form(cookie, "company=c1&network=bluesky", "cross-site"))).status, 403, "only from its own page");
  const theirs = await call(ORIGIN + "/connect", form(cookie, "company=c2&network=bluesky"));
  assert.ok(theirs.status === 400 && (await theirs.text()).includes("Not your company."));
  const review = await call(ORIGIN + "/connect", form(cookie, "company=c1&network=instagram"));
  assert.ok(review.status === 400 && /That network can.{1,6}t be connected yet\./.test(await review.text()));
  // All done: nothing in whoami, nothing in the instructions
  run(`UPDATE founder_step SET milestones = ?, companies = ? WHERE user_id = 'u1'`, JSON.stringify({ ideasOn: nowIso }), JSON.stringify({ c1: { step: null, m: { payReady: nowIso, social: nowIso } } }));
  assert.equal((await tool(ada.token, "whoami", {})).data.setup, undefined);
  assert.doesNotMatch(await instructions(ada.token), /Setup still open/);
  // A stop of the daily ideas counts as done for them
  run(`UPDATE founder_step SET milestones = '{}' WHERE user_id = 'u1'`);
  run(`INSERT OR REPLACE INTO ideas_state (user_id, stopped_at) VALUES ('u1', ?)`, nowIso);
  assert.equal((await tool(ada.token, "whoami", {})).data.setup, undefined);
  run(`DELETE FROM ideas_state`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
