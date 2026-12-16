// Checks for the emails with the next step (src/platform/step-mail.ts):
// node scripts/check.mjs step-mail. The real worker with D1 on Node's SQLite
// (every migration, in order), Resend faked. One case per test:
// - which email: by founder-step.ts's step, each once, none while daily
//   ideas are on or something changed in 3 days, "choose" in its order;
// - the eleven texts: one step each, the message in a link that opens their
//   AI (or to paste), the words are the links, the stop link;
// - who gets them: only a yes, only with STEP_MAILS on, one a week;
// - the end: the stop link (No thanks), an answer to ideas@, two in a row
//   without the step taken.
// With STEP_MAIL_PREVIEWS=<folder>: the eleven as HTML there, for Jan.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { BRANDS } from "../src/platform/brand";
import { letterLayout, writtenOut } from "../src/platform/email-layout";
import { nextEmail, sendStepMails, stepEmail, stepMailAnswered, stepWhy, STOP_PATH, stopUrl } from "../src/platform/step-mail";
import type { Founder } from "../src/platform/founder-step";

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

// ---------- D1 on Node's SQLite (as in signup-mail-test.ts) ----------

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
const D = 86400_000;
const T0 = Date.now();
const ago = (days: number, from = T0) => new Date(from - days * D).toISOString();

let mails: { key: string | null; body: any }[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url !== "https://api.resend.com/emails") throw new Error("no network in checks: " + url);
  mails.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
  return Response.json({ id: "re_" + mails.length });
}) as typeof fetch;
const env: any = { DB, WAITLIST: "off", STEP_MAILS: "on", BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x" };
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const open = (url: string, init: RequestInit = {}) => worker.fetch(new Request(url, { redirect: "manual", ...init }), env, ctx);

run(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES ('dcr_claude', 'Claude', '["https://claude.ai/api/mcp/auth_callback"]', 'dcr', ?)`, ago(30));
/** A founder 10 days in, connected to Claude, a company made 8 days ago, nothing live: step "live" */
function founder(id: string, choice: "yes" | "no" | null, o: { name?: string } = {}) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, o.name ?? `${id[0].toUpperCase()}${id.slice(1)} Example`, `${id}@founder.example`, ago(10), ago(10));
  if (choice) run(`INSERT INTO mail_steps (user_id, choice, at, text, lang, via, asked_at) VALUES (?, ?, ?, 'We email you ...', 'en', 'sign-up', ?)`, id, choice, ago(10), ago(10));
  run(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at, last_used_at) VALUES (?, ?, 'full', 'dcr_claude', 'Claude', ?, ?)`, "g_" + id, id, ago(9), ago(8));
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'idea', ?)`, "c_" + id, id, `${id} co`, id, ago(8));
  run(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, ok, ms) VALUES (?, ?, ?, 'Claude', 'createCompany', 1, 5)`, ago(8), "c_" + id, "g_" + id);
}
const goLive = (id: string, days: number) => {
  run(`INSERT INTO funnel_event (user_id, kind, feature, first_at, last_at, hits) VALUES (?, 'site_live', 'site', ?, ?, 1)`, id, ago(days), ago(days));
  run(`INSERT INTO company_app (company_id, name, live) VALUES (?, 'site', 1)`, "c_" + id);
};

// ---------- Which one ----------

const F = (step: string | null, m: Founder["milestones"] = {}, n: Partial<Founder["now"]> = {}, since = ago(4)): Pick<Founder, "place" | "milestones" | "now"> => ({
  place: { step: step as any, since, stuck: false, reason: null },
  milestones: m,
  now: { connected: true, company: true, live: true, listed: false, member: false, paying: false, card: false, visitors: 0, ideasStopped: false, ...n }
});

await test("which email: one per step, by founder-step.ts's step; none for a step without one", () => {
  const by = (step: string, m: Founder["milestones"] = {}) => nextEmail(F(step, m), [], "claude", T0);
  assert.deepEqual(
    ["connect", "ask", "company", "live", "form", "voice", "voiceConfirm", "offer", "ideas"].map((s) => by(s)),
    [1, 2, 2, 3, 4, 5, 5, 7, 11]
  );
  for (const s of ["wait", "invite", "card", "social", "post"]) assert.equal(by(s), null, s);
  assert.equal(nextEmail(F(null), [], "claude", T0), null, "the last step: none");
  assert.equal(by("payForm", { payForm: ago(5) }), null, "Stripe's form: the reminders first (stripe-onboarding-reminder.ts)");
  assert.equal(by("payForm", { payForm: ago(15) }), 8);
  assert.equal(by("offer", { offerTest: ago(5) }), null, "something to buy in test already");
});

await test("which email: each once; none while daily ideas are on, or with a change in the last 3 days", () => {
  assert.equal(nextEmail(F("live"), [3], "claude", T0), null);
  assert.equal(nextEmail(F("ideas", { ideasOn: ago(9) }), [], "claude", T0), null, "daily ideas carry the step");
  assert.equal(nextEmail(F("ideas", { ideasOn: ago(9) }, { ideasStopped: true }), [], "claude", T0), 11, "stopped: the email again");
  assert.equal(nextEmail(F("live", {}, {}, ago(1)), [], "claude", T0), null, "on the step a day");
  assert.equal(nextEmail(F("live", {}, { did: ago(2) }), [], "claude", T0), null, "a change 2 days ago");
  assert.equal(nextEmail(F("live", {}, { called: ago(1) }), [], "claude", T0), null, "a tool call yesterday");
});

await test("which email on \"choose\": people first, then a name, Google, something to sell; ChatGPT gets no 7", () => {
  const choose = (m: Founder["milestones"], visitors: number, sent: number[], app: any = "claude") => nextEmail(F("choose", { live: ago(30), ...m }, { visitors }), sent, app, T0);
  assert.equal(choose({}, 3, []), 9);
  assert.equal(choose({}, 3, [9]), 6);
  assert.equal(choose({}, 30, []), 6, "seen by enough: no 9");
  assert.equal(choose({ domain: ago(10) }, 30, []), 10);
  assert.equal(choose({ domain: ago(10) }, 30, [10]), 7);
  assert.equal(choose({ domain: ago(10) }, 30, [10], "chatgpt"), null);
  assert.equal(nextEmail(F("choose", { live: ago(5) }, { visitors: 0 }), [], "claude", T0), null, "live 5 days: too soon for any");
  assert.equal(nextEmail(F("pay", { live: ago(30) }), [], "claude", T0), 7);
});

// ---------- The texts ----------

const firmkit = BRANDS.firmkit;
const SUBJECTS = ["I made a website on my walk to work", "Under three minutes", "Live eight times in one morning", "Does your form save anything?", "Two settings, then just talk", "Seventeen names", "Put a price on it", "One real euro, as a test", "770 visitors, nobody started", "My mother's hair salon", "Nine ideas, two wrong"];
const STOP = "https://firmkit.ai/steps/stop/kim.sig";
const kim = (o: object = {}) => ({ brand: firmkit, firstName: "Kim", ai: "Claude", app: "claude" as const, ...o });

await test("the eleven: their subjects, Hi Kim, signed Jan, the stop link last; Firmkit or OpenPolsia by brand, also in the message", () => {
  for (let e = 1; e <= 11; e++) {
    const m = stepEmail(e, kim(), STOP);
    assert.equal(m.subject, SUBJECTS[e - 1]);
    assert.ok(m.text.startsWith("Hi Kim,\n\n"), e + "");
    assert.ok(m.text.endsWith(`\n\nJan\n\nStop these emails: ${STOP}\n`), e + "");
    assert.ok(!/OpenPolsia/.test(m.text), e + ": Firmkit's");
    assert.ok(!/OpenPolsia|Firmkit/.test(stepEmail(e, kim({ brand: BRANDS.openpolsia }), STOP).text.replace(/OpenPolsia/g, "")), e + ": OpenPolsia's");
  }
  assert.ok(stepEmail(1, kim({ ai: null, app: null }), STOP).text.includes("Your AI isn't connected yet. Connect it: https://firmkit.ai/start/ai, then click Connect and Allow."));
  assert.ok(stepEmail(1, kim(), STOP).text.includes("Your Claude isn't connected yet. Connect Claude: https://firmkit.ai/start/ai, then"));
  assert.ok(stepEmail(8, kim(), STOP).text.includes("Go on where you stopped: https://firmkit.ai/get-paid. Then try it with one euro."));
});

await test("a message for their AI: a link that opens it filled in (Claude, Grok, Grok Bot, ChatGPT with @), else to paste", () => {
  const claude = stepEmail(3, kim(), STOP).text;
  const msg = "Use Firmkit: show me my website, then put it live when I say yes.";
  assert.ok(claude.includes(`Yours is still only visible to you. Ask Claude to put it live: https://claude.ai/new?q=${encodeURIComponent(msg).replace(/\.$/, "%2E")} and tap send. It says:\n\n"${msg}"`));
  assert.ok(stepEmail(3, kim({ ai: "Grok", app: null }), STOP).text.includes("Ask Grok to put it live: https://grok.com/?q="));
  assert.ok(stepEmail(3, kim({ ai: "Grok Bot", app: null }), STOP).text.includes("Ask Grok Bot to put it live: https://cursor.com/grok-bot/link/v1/prompt?text="));
  const chatgpt = stepEmail(3, kim({ ai: "ChatGPT", app: "chatgpt" }), STOP).text;
  assert.ok(chatgpt.includes("https://chatgpt.com/?prompt=") && chatgpt.includes(`"\n\nIn ChatGPT, type @ and pick Firmkit first.`));
  assert.ok(stepEmail(3, kim({ ai: "Cursor", app: "cursor" }), STOP).text.includes(`Yours is still only visible to you. Ask Cursor to put it live. Send it this:\n\n"${msg}"`), "on a computer only: to paste");
  assert.ok(stepEmail(3, kim({ ai: null, app: null }), STOP).text.includes("Ask your AI to put it live. Send it this:"));
  assert.ok(stepEmail(11, kim(), STOP).text.includes("You need a paid Claude plan for this.") && !stepEmail(11, kim({ ai: "Grok", app: null }), STOP).text.includes("paid Claude plan"));
});

await test("ready for voice: Claude's two settings, Grok Bot's own; at most 70 words", () => {
  const claude = stepEmail(5, kim(), STOP);
  assert.ok(claude.text.includes("1. In Claude: Firmkit on Always allow: https://claude.ai/customize/connectors/yours.\n2. In Firmkit: Confirm in the chat: https://firmkit.ai/account on."));
  assert.ok(claude.text.includes("Then open Claude: https://claude.ai/new, tap the voice button and say:"), "no message in the link: it is spoken");
  const bot = stepEmail(5, kim({ ai: "Grok Bot", app: null }), STOP);
  assert.ok(bot.text.includes("1. When your Bot asks before a Firmkit step: Always allow.") && bot.text.includes("Then open your Bot: https://cursor.com/grok-bot/link/v1/prompt?text="));
  for (const m of [claude, bot]) {
    const words = m.text.replace(/https:\S+/g, "").split("\n\nStop these emails")[0].split(/\s+/).filter((w) => /\w/.test(w)).length;
    assert.ok(words <= 70, `${words} words`);
  }
});

await test("as HTML (the one look, #672): the words are the links, no address written out, why in the footer", () => {
  for (let e = 1; e <= 11; e++) {
    const m = stepEmail(e, kim(), STOP);
    const html = letterLayout(firmkit, m.text, { links: m.links, why: stepWhy(firmkit) });
    assert.deepEqual(writtenOut(html), [], `${e}: ${writtenOut(html)}`);
    assert.ok(html.includes(`>Stop these emails</a>`), e + "");
    assert.ok(html.includes("These are our own tips about Firmkit."), e + "");
    for (const l of m.links) assert.ok(html.includes(`>${l.words}</a>`), `${e}: ${l.words}`);
  }
  const voice = letterLayout(firmkit, stepEmail(5, kim(), STOP).text, { links: stepEmail(5, kim(), STOP).links });
  assert.ok(voice.includes(`1. In Claude: Firmkit on <a href="https://claude.ai/customize/connectors/yours">Always allow</a>.<br>2. In Firmkit: <a href="https://firmkit.ai/account">Confirm in the chat</a> on.`));
});

// ---------- Sending ----------

founder("ann", "yes");
founder("bob", "no");
founder("cy", null);
founder("dee", "yes");
// (dee: busy all along, a tool call "now" in every run below)
run(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, ok, ms) VALUES (?, 'c_dee', 'g_dee', 'Claude', 'whoami', 1, 5)`, ago(-40));

await test("off until STEP_MAILS is on: nothing goes", async () => {
  mails = [];
  assert.equal(await sendStepMails({ ...env, STEP_MAILS: "" }, T0), 0);
  assert.equal(await sendStepMails({ ...env, STEP_MAILS: undefined }, T0), 0);
  assert.equal(mails.length, 0);
});

await test("only to a yes, quiet 3 days: one email, their step's, from and to ideas@, the one-click header; kept", async () => {
  mails = [];
  assert.equal(await sendStepMails(env, T0), 1, "ann only: bob said no, cy was never asked, dee is busy");
  const m = mails[0].body;
  assert.deepEqual(m.to, ["ann@founder.example"]);
  assert.equal(m.subject, "Live eight times in one morning");
  assert.ok(m.text.startsWith("Hi Ann,\n\n"));
  assert.equal(m.from, "OpenPolsia <ideas@openpolsia.com>");
  assert.equal(m.reply_to, "ideas@openpolsia.com");
  assert.match(m.headers["List-Unsubscribe"], new RegExp(`^<${ORIGIN}${STOP_PATH}ann\\.[A-Za-z0-9_-]{43}>$`));
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.match(m.html, />Ask Claude to put it live<\/a> and tap send/);
  assert.equal(mails[0].key, "step-mail-ann-3");
  assert.deepEqual(q(`SELECT emails, emailed_step, idle, ended FROM mail_steps WHERE user_id = 'ann'`)[0], { emails: "3", emailed_step: "live", idle: 0, ended: null });
});

await test("at most one a week; the same step has no second email; the next step's a week on", async () => {
  mails = [];
  assert.equal(await sendStepMails(env, T0 + 3 * D), 0, "within the week");
  assert.equal(await sendStepMails(env, T0 + 8 * D), 0, "still 'live': its one email went");
  goLive("ann", 0);
  assert.equal(await sendStepMails(env, T0 + 2 * D), 0, "live now, but within the week");
  assert.equal(await sendStepMails(env, T0 + 8 * D), 1);
  assert.equal(mails[0].body.subject, "Does your form save anything?");
  assert.deepEqual(q(`SELECT emails, emailed_step, idle FROM mail_steps WHERE user_id = 'ann'`)[0], { emails: "3,4", emailed_step: "form", idle: 0 });
});

await test("an answer to one (by its subject, to ideas@): they end; another subject is not one", async () => {
  assert.equal(await stepMailAnswered(DB, "ann", "Re: Something else"), false);
  assert.equal(await stepMailAnswered(DB, "bob", "Re: Live eight times in one morning"), false, "never sent one");
  assert.equal(await stepMailAnswered(DB, "ann", "Re: Live eight times in one morning"), true);
  assert.equal(q(`SELECT ended FROM mail_steps WHERE user_id = 'ann'`)[0].ended, "replied");
  mails = [];
  assert.equal(await sendStepMails(env, T0 + 30 * D), 0);
});

await test("two in a row without the step taken: they end (Jan's list)", async () => {
  founder("eve", "yes");
  goLive("eve", 40);
  run(`INSERT INTO company_traffic_day (company_id, day, visitors, signups, updated_at) VALUES ('c_eve', ?, 1, 1, ?)`, ago(35).slice(0, 10), ago(35));
  // On "choose", with 9 and 6 to come
  mails = [];
  assert.equal(await sendStepMails(env, T0), 1);
  assert.equal(mails.at(-1)!.body.subject, "770 visitors, nobody started");
  assert.equal(await sendStepMails(env, T0 + 8 * D), 1);
  assert.equal(mails.at(-1)!.body.subject, "Seventeen names");
  assert.equal(await sendStepMails(env, T0 + 16 * D), 0);
  assert.deepEqual(q(`SELECT emails, idle, ended FROM mail_steps WHERE user_id = 'eve'`)[0], { emails: "9,6", idle: 1, ended: "no step twice" });
});

await test("the stop link: GET only asks, POST is their No thanks; a forged one is refused", async () => {
  const url = await stopUrl(SECRET, "dee", BRANDS.openpolsia);
  assert.ok(url.startsWith(`${ORIGIN}${STOP_PATH}dee.`));
  const ask = await open(url);
  assert.equal(ask.status, 200);
  assert.match(await ask.text(), /<form method="post"><button>Stop them<\/button><\/form>/);
  assert.equal(q(`SELECT choice FROM mail_steps WHERE user_id = 'dee'`)[0].choice, "yes");
  assert.equal((await open(url.replace("dee.", "ann."), { method: "POST" })).status, 404);
  assert.equal((await open(url, { method: "POST" })).status, 200);
  assert.deepEqual(q(`SELECT choice, via FROM mail_steps WHERE user_id = 'dee'`)[0], { choice: "no", via: "account" });
  mails = [];
  assert.equal(await sendStepMails(env, T0 + 30 * D), 0);
});

// ---------- The previews, for Jan ----------

const dir = process.env.STEP_MAIL_PREVIEWS;
if (dir) {
  mkdirSync(dir, { recursive: true });
  const party = "Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam · ";
  const save = (name: string, e: number, o: object = {}) => {
    const m = stepEmail(e, kim(o), STOP);
    const html = letterLayout(firmkit, m.text, { links: m.links, why: stepWhy(firmkit) }).replace("<!--el-party-->", party);
    writeFileSync(join(dir, `${name}.html`), html.replace("<body", `<body data-subject="${m.subject.replace(/"/g, "&quot;")}"`).replace(/(<td class="el-body"[^>]*>)/, `$1<p style="color:#888;font-size:13px">Subject: <strong>${m.subject.replace(/</g, "&lt;")}</strong></p>`));
    writeFileSync(join(dir, `${name}.txt`), `Subject: ${m.subject}\n\n${m.text}`);
  };
  for (let e = 1; e <= 11; e++) save(String(e).padStart(2, "0"), e);
  save("05-grok-bot", 5, { ai: "Grok Bot", app: null });
  save("03-chatgpt", 3, { ai: "ChatGPT", app: "chatgpt" });
  save("03-other-ai", 3, { ai: "Cursor", app: "cursor" });
  console.log("previews in", dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
