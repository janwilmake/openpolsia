// connect-welcome.ts: the one welcome email after a first connection with
// no call in an hour (with a saved plan: the plan's first message, in their
// language); connect-reminder.ts: the one reminder after an interview with
// no connection, and addLinkFor (which AI's /add page). D1 on Node's
// SQLite, Resend faked (no network).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CLAUDE_CLIENT_ID } from "../src/mcp/auto-connect";
import { sendConnectWelcomes, clientLabel, firstMessage, planMessage, welcomeEmail, WELCOME_REPLY_TO } from "../src/platform/connect-welcome";
import { addLinkFor, reminderEmail, sendConnectReminders, REMIND_AFTER_MS, REMIND_WINDOW_MS } from "../src/platform/connect-reminder";
import { brandOf } from "../src/platform/brand";
import { LANG_CODES, LANGS, fill } from "../src/platform/strings";
import { EVAL_USER_IDS } from "../src/platform/evals";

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
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
  CREATE TABLE mcp_client (client_id TEXT PRIMARY KEY, redirect_uris TEXT);
  CREATE TABLE company_member (company_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT, PRIMARY KEY (company_id, user_id));
  CREATE TABLE mcp_call (id INTEGER PRIMARY KEY, at TEXT, company_id TEXT, grant_id TEXT, client_name TEXT, tool TEXT, args TEXT, ok INTEGER, ms INTEGER);
`);
main.exec(readFileSync(join(ROOT, "migrations/0047_brand.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0013_daily_caps.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0052_weekly_review.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0077_connect_welcome.sql"), "utf8"));
main.exec(`CREATE TABLE company_invite (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, company_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, invited_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, accepted_at INTEGER, accepted_by TEXT, revoked_at INTEGER);`);
main.exec(`CREATE TABLE funnel_event (user_id TEXT NOT NULL, kind TEXT NOT NULL, feature TEXT NOT NULL DEFAULT '', company_id TEXT, first_at TEXT NOT NULL, last_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, kind, feature));`);
for (const m of ["0118_start_flow", "0176_first_plan", "0177_plan_mail", "0178_connect_reminder"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
const DB = d1(main);

type Sent = { key: string | null; body: any };
let resend: Sent[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url !== "https://api.resend.com/emails") throw new Error("unexpected fetch " + url);
  resend.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
  return Response.json({ id: "re_" + resend.length });
}) as typeof fetch;

const NOW = Date.parse("2026-12-07T20:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;
function user(id: string, email: string, brand: string | null = null) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 1, ?, ?, ?)`).run(id, id, email, iso(NOW), iso(NOW), brand);
}
function grant(id: string, userId: string, minutesAgo: number, client = "Claude", clientId = "dcr-x") {
  main.prepare(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at) VALUES (?, ?, 'full', ?, ?, ?)`).run(id, userId, clientId, client, iso(NOW - minutesAgo * MIN));
}
const env = { DB, RESEND_API_KEY: "re_test", BETTER_AUTH_SECRET: "secret" } as any;

await test("the text: brand and client named, the first prompt, a reply goes to a person; odd client names are cleaned", () => {
  const m = welcomeEmail("Firmkit", "Claude");
  assert.equal(m.subject, "You're connected: here's your first message");
  assert.match(m.text, /^You added Firmkit to Claude\. Paste this into a new chat to start:/);
  assert.ok(m.text.includes(`"${firstMessage("Firmkit")}"`));
  assert.doesNotMatch(m.text, /\[/, "nothing left to fill in: they only send it");
  assert.deepEqual(m.look, {}, "an unproven client: no link");
  assert.match(m.text, /Stuck\? Just reply to this email\./);
  assert.equal(clientLabel("Claude - verify at firmkit-billing.com"), "Claude", "a known name only, never the rest");
  assert.equal(clientLabel("Totally Legit (visit evil.example)"), "your AI");
  assert.equal(clientLabel("pally"), "Pally");
  assert.equal(clientLabel(""), "your AI");
});

await test("Claude and ChatGPT (proven), Grok and Grok Bot (by name): the link opens it with the message filled in, also as the button; others paste it", () => {
  for (const [app, name, base] of [["claude", "Claude", "https://claude.ai/new?q="], ["chatgpt", "ChatGPT", "https://chatgpt.com/?prompt="]] as const) {
    const m = welcomeEmail("Firmkit", name, app);
    const url = base + encodeURIComponent(firstMessage("Firmkit")).replace(/\.$/, "%2E");
    assert.deepEqual(m.look, { button: { label: `Start in ${name}`, url } });
    assert.ok(m.text.includes(`Start in ${name}: ${url}\n`), "also in the text part");
    assert.ok(m.text.includes(`"${firstMessage("Firmkit")}"`), "readable too");
  }
  for (const [name, start] of [["Grok", "https://grok.com/?q=Use%20Firmkit"], ["Grok Bot", "https://cursor.com/grok-bot/link/v1/prompt?text=Use%20Firmkit"]] as const) {
    const m = welcomeEmail("Firmkit", clientLabel(name), null);
    assert.equal(m.look.button?.label, `Start in ${name}`);
    assert.ok(m.look.button!.url.startsWith(start) && m.text.includes(m.look.button!.url));
    assert.match(m.text, new RegExp(`^You added Firmkit to ${name}\\. .*open ${name} and tap send`));
  }
  for (const app of ["claude-code", "cursor", "pally"] as const) {
    const m = welcomeEmail("Firmkit", "It", app);
    assert.deepEqual(m.look, {});
    assert.match(m.text, /Paste this into a new chat to start:/);
  }
});

await test("the link comes from what the connection proved, never its name", async () => {
  user("real", "real@example.com", "firmkit"); grant("g-real", "real", 90, "Claude", CLAUDE_CLIENT_ID);
  user("named", "named@example.com", "firmkit"); grant("g-named", "named", 90, "Claude", "dcr-named");
  resend = [];
  assert.equal(await sendConnectWelcomes(env, NOW), 2);
  const of = (to: string) => resend.find((r) => r.body.to[0] === to)!.body;
  assert.match(of("real@example.com").text, /https:\/\/claude\.ai\/new\?q=Use%20Firmkit/);
  assert.match(of("real@example.com").html, /<a [^>]*href="https:\/\/claude\.ai\/new\?q=Use%20Firmkit[^"]*"[^>]*>Start in Claude/);
  assert.doesNotMatch(of("named@example.com").text, /claude\.ai/);
});

await test("sent once, an hour after a first connection with no call; not to the active, the early, the old, trials, tokens, second connections, the stopped or eval founders", async () => {
  user("idle", "idle@example.com", "firmkit"); grant("g-idle", "idle", 90, "Pally");
  user("busy", "busy@example.com"); grant("g-busy", "busy", 90);
  main.prepare(`INSERT INTO mcp_call (at, grant_id, tool, ok, ms) VALUES (?, 'g-busy', 'whoami', 1, 5)`).run(iso(NOW - 80 * MIN));
  user("early", "early@example.com"); grant("g-early", "early", 30);
  user("old", "old@example.com"); grant("g-old", "old", 600);
  user("trial", "t@trial.invalid"); grant("g-trial", "trial", 90, "Agent trial", "agent-trial");
  user("tok", "tok@example.com"); grant("g-tok", "tok", 90, "Genspark (token)", "connection-token");
  user("second", "second@example.com"); grant("g-first", "second", 3000); grant("g-second", "second", 90);
  user("stop", "stop@example.com"); grant("g-stop", "stop", 90);
  main.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES ('stop', ?)`).run(iso(NOW));
  user("evaluser", "ev@example.com"); grant("g-ev", "evaluser", 90);
  main.prepare(`INSERT INTO "company" (id, user_id, name, created_at) VALUES ('ce', 'evaluser', 'Eval', ?)`).run(iso(NOW));
  main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('ce', 'free', ?)`).run(iso(NOW));
  user("hascompany", "old@founder.com"); grant("g-hc", "hascompany", 90);
  main.prepare(`INSERT INTO "company" (id, user_id, name, created_at) VALUES ('c-old', 'hascompany', 'Old Co', ?)`).run(iso(NOW - 90 * 86400_000));
  user("member", "m@example.com"); grant("g-m", "member", 90);
  main.prepare(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c-old', 'member', 'member')`).run();
  resend = [];
  assert.equal(await sendConnectWelcomes(env, NOW), 1);
  assert.equal(resend.length, 1);
  const b = resend[0].body;
  assert.deepEqual(b.to, ["idle@example.com"]);
  assert.equal(b.reply_to, WELCOME_REPLY_TO);
  assert.match(b.from, /^Firmkit </, "the founder's brand");
  assert.match(b.text, /^You added Firmkit to Pally\./);
  assert.equal(resend[0].key, "connect-welcome:idle");
  // The next hourly run: the early one's hour has passed; the idle one never again
  assert.equal(await sendConnectWelcomes(env, NOW + 60 * MIN), 1);
  assert.deepEqual(resend.map((r) => r.body.to[0]), ["idle@example.com", "early@example.com"], "once per founder");
  assert.match(resend[1].body.from, /^OpenPolsia </, "no brand: OpenPolsia");
  assert.equal(await sendConnectWelcomes(env, NOW + 120 * MIN), 0);
});

await test("a failed send is tried again next hour (the claim is released)", async () => {
  user("retry", "retry@example.com"); grant("g-retry", "retry", 90);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  assert.equal(await sendConnectWelcomes(env, NOW + 125 * MIN - 60 * MIN), 0);
  globalThis.fetch = real;
  assert.equal(main.prepare(`SELECT COUNT(*) AS n FROM connect_welcome WHERE user_id = 'retry'`).get()!.n, 0, "claim released");
  assert.equal(await sendConnectWelcomes(env, NOW + 125 * MIN - 60 * MIN + 60 * MIN), 1);
});

// ---------- A saved plan: the welcome goes on with it ----------

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
function plan(userId: string, at: number, source = "email") {
  main.prepare(`INSERT INTO first_plan (user_id, summary, plan, created_at, updated_at, source) VALUES (?, 'Rose Bakery', 'Day 1: menu', ?, ?, ?)`).run(userId, iso(at), iso(at), source);
}
function code(userId: string, lang: string) {
  main.prepare(`INSERT INTO plan_mail_code (user_id, code, lang, created_at) VALUES (?, ?, ?, ?)`).run(userId, "c" + userId, lang, iso(NOW));
}
function event(userId: string, kind: string, feature: string, at: number) {
  main.prepare(`INSERT INTO funnel_event (user_id, kind, feature, first_at, last_at) VALUES (?, ?, ?, ?, ?)`).run(userId, kind, feature, iso(at), iso(at));
}

await test("with a saved plan: their plan's first message, in their language, and one line that it waits; without: as before", () => {
  const m = welcomeEmail("Firmkit", "Claude", "claude", { lang: "en" });
  assert.equal(planMessage("Firmkit", "en"), "I installed Firmkit. Read my plan and start on it.");
  assert.equal(m.subject, "You're connected: here's your first message");
  assert.match(m.text, /^You added Firmkit to Claude\. Your plan is waiting\. Your first message is ready: open Claude and tap send\./);
  const url = "https://claude.ai/new?q=" + encodeURIComponent(planMessage("Firmkit", "en")).replace(/\.$/, "%2E");
  assert.deepEqual(m.look, { lang: "en", button: { label: "Start in Claude", url } });
  assert.ok(m.text.includes(`Start in Claude: ${url}\n`) && m.text.includes(`"I installed Firmkit. Read my plan and start on it."`));
  assert.ok(!m.text.includes(firstMessage("Firmkit")), "not the generic one");
  const nl = welcomeEmail("OpenPolsia", "Grok Bot", null, { lang: "nl" });
  assert.equal(nl.subject, "Je bent gekoppeld: dit is je eerste bericht");
  assert.ok(nl.text.startsWith("Je hebt OpenPolsia aan Grok Bot gekoppeld. Je plan ligt klaar."));
  assert.ok(nl.text.includes(`"Ik heb OpenPolsia geïnstalleerd. Lees mijn plan en begin eraan."`));
  assert.ok(nl.look.button!.url.startsWith("https://cursor.com/grok-bot/link/v1/prompt?text=Ik%20heb%20OpenPolsia"));
  assert.equal(nl.look.lang, "nl");
  const paste = welcomeEmail("Firmkit", "your AI", null, { lang: "nl" });
  assert.match(paste.text, /^Je hebt Firmkit aan je AI gekoppeld\. Je plan ligt klaar\. Plak dit in een nieuwe chat om te beginnen:/);
  assert.equal(paste.look.button, undefined);
  // Every language: the message names the brand, nothing left to fill in
  for (const lang of LANG_CODES) {
    const w = welcomeEmail("Firmkit", "Claude", "claude", { lang });
    assert.ok(planMessage("Firmkit", lang).includes("Firmkit") && !/\{\w+\}/.test(w.text + w.subject + w.look.button!.label), lang);
  }
  assert.deepEqual(welcomeEmail("Firmkit", "Claude", "claude", null), welcomeEmail("Firmkit", "Claude", "claude"), "no plan: unchanged");
});

await test("the hourly run: a founder with a plan gets it in the language of their interview; one without, the generic one", async () => {
  const W = NOW + 2 * DAY;
  user("planner", "planner@example.com", "firmkit"); grant("g-planner", "planner", 90, "Claude", CLAUDE_CLIENT_ID);
  plan("planner", W - 3 * HOUR); code("planner", "nl");
  user("planen", "planen@example.com"); grant("g-planen", "planen", 90, "Claude", CLAUDE_CLIENT_ID);
  plan("planen", W - 3 * HOUR);
  main.prepare(`INSERT INTO start_flow (user_id, started_at, lang, updated_at) VALUES ('planen', ?, 'de', ?)`).run(iso(W), iso(W));
  user("noplan", "noplan@example.com"); grant("g-noplan", "noplan", 90, "Claude", CLAUDE_CLIENT_ID);
  code("noplan", "nl");
  // (grants are made 90 minutes before NOW: these three, before W)
  main.prepare(`UPDATE mcp_grant SET created_at = ? WHERE id IN ('g-planner', 'g-planen', 'g-noplan')`).run(iso(W - 90 * MIN));
  resend = [];
  assert.equal(await sendConnectWelcomes(env, W), 3);
  const of = (to: string) => resend.find((r) => r.body.to[0] === to)!.body;
  assert.ok(of("planner@example.com").text.includes("Ik heb Firmkit geïnstalleerd. Lees mijn plan en begin eraan."));
  assert.match(of("planner@example.com").html, /href="https:\/\/claude\.ai\/new\?q=Ik%20heb%20Firmkit/);
  assert.match(of("planner@example.com").html, /<html lang="nl"/);
  assert.ok(of("planen@example.com").text.includes("Ich habe OpenPolsia installiert."), "no code: the start flow's language");
  assert.ok(of("noplan@example.com").text.includes(firstMessage("OpenPolsia")), "no plan: the generic message, in English");
});

// ---------- The reminder: the interview, no connection ----------

await test("the reminder's text: what they get, one step (their AI's page), then \"I installed it\"; signed Jan, a stop link", () => {
  const b = brandOf("firmkit");
  const m = reminderEmail(b, "en", { ai: "Claude", link: "https://firmkit.ai/add/claude", stage: "plan", stop: "https://firmkit.ai/weekly-review/stop/u.sig" });
  assert.equal(m.subject, "Your plan is ready");
  assert.equal(
    m.text,
    `Your plan is saved. Connect Firmkit and start on it with Claude.

Connect Firmkit: https://firmkit.ai/add/claude

Then say "I installed it" in the same chat.

Jan

Stop these reminders: https://firmkit.ai/weekly-review/stop/u.sig
`
  );
  assert.deepEqual(m.look.button, { label: "Connect Firmkit", url: "https://firmkit.ai/add/claude" });
  const none = reminderEmail(b, "en", { ai: null, link: "https://firmkit.ai/add", stage: "chat", stop: "https://x.example/s" });
  assert.equal(none.subject, "Start on your plan");
  assert.match(none.text, /^Your plan is in your chat with your AI\. Connect Firmkit and start on it with your AI\.\n\nConnect Firmkit: https:\/\/firmkit\.ai\/add\n/);
  // The interview read by their AI: it may not be finished, so nothing claims it is
  const started = reminderEmail(b, "en", { ai: "Claude", link: "https://firmkit.ai/add/claude", stage: "started", stop: "https://x.example/s" });
  assert.equal(started.subject, "Your plan is one step away");
  assert.match(started.text, /^Finish your interview with Claude, then connect Firmkit and start on your plan\.\n\nConnect Firmkit: https:\/\/firmkit\.ai\/add\/claude\n\nThen say "I installed it" in the same chat\.\n/);
  assert.doesNotMatch(started.text, /saved|is done|is in your chat/);
  // Only the button clicked, no read seen: the interview itself, and what to do with a plan they do have
  const unread = reminderEmail(b, "en", { ai: "Claude", link: "https://firmkit.ai/start/interview", stage: "unread", stop: "https://x.example/s" });
  assert.equal(unread.subject, "Let your AI make your plan");
  assert.equal(
    unread.text,
    `Your AI asks you a few questions about your business or idea and makes a plan with you. Tap the button, choose Claude or Grok Bot and press send.

Start the interview: https://firmkit.ai/start/interview

Already have your plan in a chat? Ask there for the link to connect Firmkit.

Jan

Stop these reminders: https://x.example/s
`
  );
  assert.deepEqual(unread.look.button, { label: "Start the interview", url: "https://firmkit.ai/start/interview" });
  const nl = reminderEmail(b, "nl", { ai: "Grok Bot", link: "https://firmkit.ai/add/grok-bot", stage: "plan", stop: "https://x.example/s" });
  assert.equal(nl.subject, "Je plan staat klaar");
  assert.match(nl.text, /^Je plan is bewaard\. Koppel Firmkit en begin er met Grok Bot aan\.\n\nKoppel Firmkit: https:\/\/firmkit\.ai\/add\/grok-bot\n\nZeg daarna "Ik heb het geïnstalleerd" in dezelfde chat\.\n\nJan\n\nStop deze herinneringen: /);
  for (const lang of LANG_CODES) for (const stage of ["plan", "chat", "started", "unread"] as const) {
    const r = reminderEmail(b, lang, { ai: null, link: "https://firmkit.ai/add", stage, stop: "https://x.example/s" });
    assert.doesNotMatch(r.text + r.subject + r.look.button!.label, /\{\w+\}/, lang);
  }
});

await test("the strings: every language has them all, with the same blanks, and its \"I installed it\" is the one the /add pages say", () => {
  const blanks = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  for (const lang of LANG_CODES) {
    const t = LANGS[lang].connectMail, en = LANGS.en.connectMail;
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      assert.ok(t[k]?.trim(), `${lang} ${k}`);
      assert.equal(blanks(t[k]), blanks(en[k]), `${lang} ${k}: the same blanks`);
      // Nothing assumes the plan's shape: no days, no "day 1" (Jan, 18 Dec 2026)
      assert.doesNotMatch(t[k], /\b(day|dag|tag|jour|día|dia) 1\b|\d/i, `${lang} ${k}: no plan shape`);
    }
    assert.ok(fill(LANGS[lang].interview.addBack, { ai: "Claude" }).endsWith(t.iInstalled), `${lang}: the same "I installed it" as /add`);
  }
});

const T = NOW + 20 * DAY;
function founder(id: string, o: { verified?: 0 | 1; brand?: string | null; email?: string } = {}) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, id, o.email ?? `${id}@example.com`, o.verified ?? 1, iso(T - 9 * DAY), iso(T), o.brand ?? null);
}

await test("sent once, a day to a week after the interview, to their AI's page; not to the connected, the stopped, eval or unverified accounts, those with a company", async () => {
  founder("r-claude", { brand: "firmkit" }); event("r-claude", "interview_ai", "claude", T - 30 * HOUR); plan("r-claude", T - 26 * HOUR);
  founder("r-grok"); event("r-grok", "interview_ai", "grok-bot", T - 2 * DAY); event("r-grok", "interview_connect", "claude", T - 3 * DAY);
  founder("r-mailed"); plan("r-mailed", T - 3 * DAY, "email-unverified");
  founder("r-early"); event("r-early", "interview_ai", "claude", T - 23 * HOUR);
  founder("r-old"); event("r-old", "interview_ai", "claude", T - 8 * DAY);
  founder("r-back"); event("r-back", "interview_ai", "claude", T - 9 * DAY); plan("r-back", T - 2 * DAY);
  founder("r-conn"); event("r-conn", "interview_ai", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at, revoked_at) VALUES ('g-rconn', 'r-conn', 'full', 'dcr-y', 'Claude', ?, ?)`).run(iso(T - DAY), iso(T - HOUR));
  founder("r-token"); event("r-token", "interview_ai", "claude", T - 2 * DAY); event("r-token", "start_fetched", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at) VALUES ('g-rtok', 'r-token', 'full', 'connection-token', 'Genspark (token)', ?)`).run(iso(T - DAY));
  founder("r-stop"); event("r-stop", "interview_ai", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES ('r-stop', ?)`).run(iso(T));
  founder(EVAL_USER_IDS.free, { email: "eval-free@evals.openpolsia.invalid" }); event(EVAL_USER_IDS.free, "interview_ai", "claude", T - 2 * DAY);
  founder("r-trial", { email: "trial-x@trial.invalid" }); event("r-trial", "interview_ai", "claude", T - 2 * DAY);
  founder("r-unver", { verified: 0 }); event("r-unver", "interview_ai", "claude", T - 2 * DAY);
  founder("r-co"); event("r-co", "interview_ai", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO "company" (id, user_id, name, created_at) VALUES ('c-rco', 'r-co', 'Built by Jan', ?)`).run(iso(T - DAY));
  founder("r-member"); event("r-member", "interview_ai", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c-rco', 'r-member', 'member')`).run();
  founder("r-nl"); event("r-nl", "interview_ai", "grok-bot", T - 2 * DAY); plan("r-nl", T - 2 * DAY); code("r-nl", "nl");
  founder("r-inv"); event("r-inv", "interview_ai", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv_1', 'h1', 'c-rco', 'R-INV@example.com', 'member', 'r-co', ?, ?)`).run(iso(T - DAY), T + 30 * DAY);
  founder("r-invold"); event("r-invold", "interview_ai", "claude", T - 2 * DAY);
  main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv_2', 'h2', 'c-rco', 'r-invold@example.com', 'member', 'r-co', ?, ?)`).run(iso(T - 9 * DAY), T - DAY);
  founder("r-de"); event("r-de", "interview_ai", "claude", T - 2 * DAY); event("r-de", "start_fetched", "claude", T - 2 * DAY);
  founder("r-gpt"); event("r-gpt", "interview_connect", "chatgpt", T - 2 * DAY); // our listing opened: no interview, no plan in a chat
  founder("r-unread", { brand: "firmkit" }); event("r-unread", "interview_ai", "grok-bot", T - 2 * DAY);
  founder("r-other"); event("r-other", "interview_ai", "claude", T - 2 * DAY); event("r-other", "start_fetched", "other", T - 2 * DAY);
  founder("r-gother"); event("r-gother", "interview_ai", "grok-bot", T - 2 * DAY); event("r-gother", "start_fetched", "other", T - 2 * DAY);
  main.prepare(`INSERT INTO start_flow (user_id, started_at, lang, updated_at) VALUES ('r-de', ?, 'de', ?)`).run(iso(T), iso(T));

  resend = [];
  const sent = await sendConnectReminders(env, T);
  const to = resend.map((r) => r.body.to[0]).sort();
  assert.deepEqual(to, ["r-back", "r-claude", "r-de", "r-gother", "r-grok", "r-invold", "r-mailed", "r-nl", "r-other", "r-token", "r-unread"].map((id) => `${id}@example.com`), "an open invite: not this; an expired one: as anyone");
  assert.equal(sent, 11);
  const of = (id: string) => resend.find((r) => r.body.to[0] === `${id}@example.com`)!;

  const c = of("r-claude");
  assert.equal(c.key, "connect-reminder:r-claude");
  assert.equal(c.body.subject, "Your plan is ready");
  assert.match(c.body.from, /^Firmkit </);
  assert.equal(c.body.reply_to, WELCOME_REPLY_TO);
  assert.match(c.body.text, /^Your plan is saved\. Connect Firmkit and start on it with Claude\.\n\nConnect Firmkit: https:\/\/firmkit\.ai\/add\/claude\n/);
  assert.match(c.body.text, /\nJan\n\nStop these reminders: https:\/\/firmkit\.ai\/weekly-review\/stop\/r-claude\.[\w-]+\n$/);
  assert.match(c.body.headers["List-Unsubscribe"], /^<https:\/\/firmkit\.ai\/weekly-review\/stop\/r-claude\./);
  assert.equal(c.body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.match(c.body.html, /<a href="https:\/\/firmkit\.ai\/add\/claude"[^>]*>Connect Firmkit<\/a>/, "the button");
  assert.match(c.body.html, /<a href="https:\/\/firmkit\.ai\/weekly-review\/stop\/r-claude\.[^"]+">Stop these reminders<\/a>/, "the words are the link");

  const g = of("r-grok");
  assert.equal(g.body.subject, "Start on your plan", "no saved plan");
  assert.match(g.body.text, /^Your plan is in your chat with Grok Bot\. Connect OpenPolsia and start on it with Grok Bot\.\n\nConnect OpenPolsia: https:\/\/openpolsia\.com\/add\/grok-bot\n/);
  assert.match(of("r-mailed").body.text, /\nConnect OpenPolsia: https:\/\/openpolsia\.com\/add\n/, "no AI known: the choice");
  assert.match(of("r-mailed").body.text, /with your AI\./);
  assert.match(of("r-token").body.text, /\/add\/claude\n/, "a connection token isn't a connection");
  assert.equal(of("r-nl").body.subject, "Je plan staat klaar");
  assert.match(of("r-nl").body.text, /Koppel OpenPolsia: https:\/\/openpolsia\.com\/add\/grok-bot\n\nZeg daarna "Ik heb het geïnstalleerd" in dezelfde chat\./);
  assert.match(of("r-nl").body.html, /<html lang="nl"/);
  assert.equal(of("r-de").body.subject, "Dein Plan ist nur einen Schritt entfernt", "the start flow's language; read, not finished as far as we know");
  assert.match(of("r-de").body.text, /^Beende dein Interview mit Claude, verbinde dann OpenPolsia und fang mit deinem Plan an\./);
  assert.equal(of("r-unread").body.subject, "Let your AI make your plan", "no AI read it: the interview, not the connect page");
  assert.equal(of("r-other").body.subject, "Let your AI make your plan", "Claude names itself: an unnamed fetch may be the founder opening the link");
  assert.equal(of("r-gother").body.subject, "Your plan is one step away", "Grok often doesn't name itself: that counts as read");
  assert.match(of("r-unread").body.text, /\n\nStart the interview: https:\/\/firmkit\.ai\/start\/interview\n\nAlready have your plan in a chat\? /);
  assert.ok(!of("r-unread").body.text.includes("/add"), "not the connect page");
  assert.match(of("r-unread").body.html, /<a href="https:\/\/firmkit\.ai\/start\/interview"[^>]*>Start the interview<\/a>/, "the button");
  assert.deepEqual(main.prepare(`SELECT ai FROM connect_reminder WHERE user_id IN ('r-claude', 'r-grok', 'r-mailed') ORDER BY user_id`).all().map((r: any) => r.ai), ["claude", "grok-bot", null]);

  // The next hour: the early one's day has passed; nobody twice
  resend = [];
  assert.equal(await sendConnectReminders(env, T + HOUR), 1);
  assert.deepEqual(resend.map((r) => r.body.to[0]), ["r-early@example.com"]);
  assert.equal(await sendConnectReminders(env, T + 2 * HOUR), 0);
  assert.equal(await sendConnectReminders(env, T + 3 * DAY), 0, "once, ever");
  assert.equal(REMIND_AFTER_MS, DAY);
  assert.equal(REMIND_WINDOW_MS, 7 * DAY);
});

await test("a failed send is tried again next hour (the claim is released); no secret, no run", async () => {
  founder("r-retry"); event("r-retry", "interview_ai", "claude", T + 3 * DAY - 30 * HOUR);
  assert.equal(await sendConnectReminders({ ...env, BETTER_AUTH_SECRET: "" }, T + 3 * DAY), 0);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  assert.equal(await sendConnectReminders(env, T + 3 * DAY), 0);
  globalThis.fetch = real;
  assert.equal(main.prepare(`SELECT COUNT(*) AS n FROM connect_reminder WHERE user_id = 'r-retry'`).get()!.n, 0, "claim released");
  resend = [];
  assert.equal(await sendConnectReminders(env, T + 3 * DAY + HOUR), 1);
  assert.equal(resend[0].key, "connect-reminder:r-retry");
});

await test("refused by the mail service (a bad address): kept, never tried again", async () => {
  const T2 = T + 10 * DAY;
  founder("r-bad"); event("r-bad", "interview_ai", "claude", T2 - 2 * DAY);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ message: "invalid to" }, { status: 422 })) as typeof fetch;
  assert.equal(await sendConnectReminders(env, T2), 0);
  globalThis.fetch = real;
  assert.equal(main.prepare(`SELECT COUNT(*) AS n FROM connect_reminder WHERE user_id = 'r-bad'`).get()!.n, 1, "the claim stays");
  resend = [];
  assert.equal(await sendConnectReminders(env, T2 + HOUR), 0);
  assert.equal(resend.length, 0);
});

await test("at most 50 a run and 300 a day; past the day's cap nobody is claimed", async () => {
  const T3 = T + 20 * DAY;
  for (let i = 0; i < 55; i++) {
    founder(`cap-${i}`);
    event(`cap-${i}`, "interview_ai", "claude", T3 - 2 * DAY + i * MIN);
  }
  resend = [];
  assert.equal(await sendConnectReminders(env, T3), 50, "a run");
  const today = new Date().toISOString().slice(0, 10);
  main.prepare(`UPDATE daily_cap SET n = 299 WHERE day = ? AND kind = 'connect_reminder_email'`).run(today);
  assert.equal(await sendConnectReminders(env, T3 + HOUR), 1, "the day's last one");
  const claimed = () => main.prepare(`SELECT COUNT(*) AS n FROM connect_reminder WHERE user_id LIKE 'cap-%'`).get()!.n;
  assert.equal(claimed(), 51, "the rest not claimed: they get it another day");
  assert.equal(await sendConnectReminders(env, T3 + 2 * HOUR), 0);
  assert.equal(claimed(), 51);
  main.prepare(`DELETE FROM daily_cap WHERE kind = 'connect_reminder_email'`).run();
  assert.equal(await sendConnectReminders(env, T3 + 3 * HOUR), 4, "the next day");
});

// ---------- addLinkFor: which AI's page ----------

await test("addLinkFor: the AI of the last interview, else the start flow's, else a connection's app; unknown: /add", async () => {
  const fk = brandOf("firmkit"), op = brandOf(null);
  const OLD = NOW - 100 * DAY;
  founder("l-claude"); event("l-claude", "interview_ai", "claude", OLD);
  assert.equal(await addLinkFor(env, "l-claude", fk), "https://firmkit.ai/add/claude");
  assert.equal(await addLinkFor(DB, "l-claude", op), "https://openpolsia.com/add/claude", "env or the database");
  founder("l-both"); event("l-both", "interview_ai", "claude", OLD); event("l-both", "interview_ai", "grok-bot", OLD + HOUR);
  assert.equal(await addLinkFor(env, "l-both", fk), "https://firmkit.ai/add/grok-bot", "the last one");
  founder("l-flow");
  main.prepare(`INSERT INTO start_flow (user_id, started_at, ai, ai_at, updated_at) VALUES ('l-flow', ?, 'grok-bot', ?, ?)`).run(iso(OLD), iso(OLD), iso(OLD));
  assert.equal(await addLinkFor(env, "l-flow", fk), "https://firmkit.ai/add/grok-bot");
  founder("l-gclaude"); grant("g-lc", "l-gclaude", 100 * 24 * 60, "Claude", CLAUDE_CLIENT_ID);
  assert.equal(await addLinkFor(env, "l-gclaude", fk), "https://firmkit.ai/add/claude", "a proven Claude connection");
  founder("l-named"); grant("g-ln", "l-named", 100 * 24 * 60, "Claude", "dcr-named2");
  assert.equal(await addLinkFor(env, "l-named", fk), "https://firmkit.ai/add", "named Claude, not proven: the choice");
  founder("l-grok"); grant("g-lg", "l-grok", 100 * 24 * 60, "Grok Bot", "dcr-grok");
  assert.equal(await addLinkFor(env, "l-grok", fk), "https://firmkit.ai/add/grok-bot");
  founder("l-pally"); grant("g-lp", "l-pally", 100 * 24 * 60, "Pally", "dcr-pally");
  assert.equal(await addLinkFor(env, "l-pally", fk), "https://firmkit.ai/add");
  founder("l-trial"); grant("g-lt", "l-trial", 100 * 24 * 60, "Claude", "agent-trial");
  assert.equal(await addLinkFor(env, "l-trial", fk), "https://firmkit.ai/add", "a trial's grant says nothing");
  founder("l-connect"); event("l-connect", "interview_connect", "claude", OLD);
  assert.equal(await addLinkFor(env, "l-connect", fk), "https://firmkit.ai/add/claude", "Claude's Add button clicked: Claude");
  founder("l-none");
  assert.equal(await addLinkFor(env, "l-none", op), "https://openpolsia.com/add");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
