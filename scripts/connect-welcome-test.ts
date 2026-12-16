// connect-welcome.ts: the one welcome email after a first connection with
// no call in an hour. D1 on Node's SQLite, Resend faked (no network).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CLAUDE_CLIENT_ID } from "../src/mcp/auto-connect";
import { sendConnectWelcomes, clientLabel, firstMessage, welcomeEmail, WELCOME_REPLY_TO } from "../src/platform/connect-welcome";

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
const env = { DB, RESEND_API_KEY: "re_test" } as any;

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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
