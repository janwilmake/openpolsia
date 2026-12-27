// Checks for the Setup card (pages/setup-card.ts; Firmkit company files:
// plans/setup-plan.md, step 5): node scripts/check.mjs setup-card.
// Rendering (pure): the open items with the menu's words and the plan's why
// (escaped), a begun one with where it stands and no "Not for us", the done
// line, what was clicked away with its undo, the daily ideas turned off;
// one Set up button that opens their AI (Claude, ChatGPT and copied, none
// connected: /start/ai) with the menu's words only, never the company's
// name or slug. The company page: the card in the Next line's place, the
// Next line kept above it for a step that guards the plan, the Next line
// as before when the plan wasn't read, no card for a member. /connect: the
// card with the rows' controls under their items (the networks, Get paid,
// the daily ideas' button, voice), the rows the plan doesn't have below
// it, and the rows as before without a plan. The route (the real worker,
// D1 on Node's SQLite with every migration): Not for us, then undo, back
// to the page it came from; not the owner (a member, an admin, a stranger)
// refused; another site refused; signed out sent to sign in.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import "../src/late-part";
import worker from "../src/worker";
import { BRANDS } from "../src/platform/brand";
import { CARD_GUARDS, SETUP_HIDE_PATH, setupCard, setupPrompt } from "../src/platform/pages/setup-card";
import { companyPageHTML, signedInPage } from "../src/platform/pages/account-pages";
import { connectBody } from "../src/platform/pages/connect-rows";
import type { PlanRow } from "../src/platform/setup-plan";
import { escapeHtml } from "../src/platform/types";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const brand = BRANDS.firmkit;
const claude = { clients: [{ ref: "claude", name: "Claude", host: "" }], lang: "en", phone: false } as any;
const chatgpt = { clients: [{ ref: "chatgpt", name: "ChatGPT", host: "" }], lang: "en", phone: false } as any;
const ROWS: PlanRow[] = [
  { item: "site", state: "done" },
  { item: "form", state: "done" },
  { item: "whatsapp", state: "started", note: "Meta reviews it", why: "customers text before they book" },
  { item: "booking", why: `customers book <b>by phone</b> & "wait"`, state: "open" },
  { item: "phone", state: "later" },
  { item: "daily-ideas", state: "later" },
  { item: "domain", state: "open" }
];
const HIDDEN = { phone: "2026-12-26T10:00:00.000Z" };
const COMPANY = { id: "c<1>" };
/** The message a link hands over */
const q = (html: string, re: RegExp) => decodeURIComponent((html.match(re) || [])[1] || "");

await test("the card: open items with the menu's words and the why escaped, a begun one with where it stands, the done line, Not for us with undo", () => {
  const html = setupCard({ company: COMPANY, rows: ROWS, hidden: HIDDEN, routines: claude }, brand);
  assert.ok(html.startsWith('<div class="card sc" id="setup">') && html.includes("<h2>Setup</h2>"));
  // The list: begun and open, in the plan's order; nothing done or later in it
  const list = html.slice(html.indexOf('<ul class="rows sc-list">'), html.indexOf("</ul>"));
  assert.deepEqual([...list.matchAll(/data-item="([^"]+)"/g)].map((m) => m[1]), ["whatsapp", "booking", "domain"]);
  assert.ok(list.includes('<span class="name">Booking page</span><small>customers book &lt;b&gt;by phone&lt;/b&gt; &amp; &quot;wait&quot;</small>'));
  assert.ok(!html.includes("<b>by phone</b>"), "the why is the team's AI's text: escaped");
  // Begun: its note, not its why, and no Not for us
  const wa = list.slice(list.indexOf('data-item="whatsapp"'), list.indexOf('data-item="booking"'));
  assert.ok(wa.includes('class="begun"') || list.includes('<li class="begun" data-item="whatsapp">'));
  assert.ok(wa.includes("<small>Meta reviews it</small>") && !wa.includes("customers text") && !wa.includes("Not for us"));
  // Open: Not for us, a POST with the company and the item
  const bk = list.slice(list.indexOf('data-item="booking"'), list.indexOf('data-item="domain"'));
  assert.ok(bk.includes(`<form method="post" action="${SETUP_HIDE_PATH}" class="later"><input type="hidden" name="company" value="c&lt;1&gt;"><input type="hidden" name="item" value="booking"><button type="submit" aria-label="Not for us: Booking page">Not for us</button></form>`));
  assert.ok(!bk.includes('name="undo"'));
  assert.equal((list.match(/>Not for us</g) || []).length, 2, "booking and domain");
  // The line under it: done, not for us (with undo), the daily ideas turned off
  const line = html.slice(html.indexOf('<div class="sc-done">'));
  assert.ok(line.includes("Done: Website live, Sign-up form works"));
  assert.match(line, /Not for us: Phone number <form method="post" action="\/api\/setup\/hide" class="later"><input type="hidden" name="company" value="c&lt;1&gt;"><input type="hidden" name="item" value="phone"><input type="hidden" name="undo" value="1"><button type="submit" aria-label="undo: Phone number">undo<\/button><\/form>/);
  assert.ok(line.includes("Turned off: Daily ideas") && !line.includes('value="daily-ideas"'), "turned off, not clicked away: no undo here");
});

await test("socials with channels chosen: a line per channel under it, escaped, in place of the why", () => {
  const rows = [{ item: "socials" as const, why: "w", state: "started" as const, note: "a channel still to do", channelLines: ["Instagram: company profile needed (<salon>). Only personal connected.", "X ✓ personal"] }];
  const html = setupCard({ company: COMPANY, rows, hidden: {}, routines: claude }, brand);
  assert.ok(html.includes('<span class="name">Social account and first post</span><small>Instagram: company profile needed (&lt;salon&gt;). Only personal connected.</small><small>X ✓ personal</small>'), html);
  assert.ok(!html.includes("<small>w</small>") && !html.includes("a channel still to do"));
  // Only channels that can't be connected here yet are left: on the list, not in what Set up asks; nothing else to do: no button
  const wait = { item: "socials" as const, state: "open" as const, note: "not open to connect yet", channelLines: ["Instagram: company profile needed. None connected."] };
  assert.ok(!setupPrompt([wait, { item: "booking", state: "open" }], brand).includes("Social account") && setupPrompt([wait, { item: "booking", state: "open" }], brand).includes("Booking page"));
  const alone = setupCard({ company: COMPANY, rows: [wait], hidden: {}, routines: claude }, brand);
  assert.ok(alone.includes('data-item="socials"') && !alone.includes(">Set up<") && !alone.includes("not open to connect yet"));
  // A type's default channels: begun says where it stands and the lines; done has the later step under the list
  const LATER = "Instagram: company profile, once connecting opens here.";
  const own = { item: "socials" as const, channelLines: [LATER], laterLines: [LATER] };
  assert.ok(setupCard({ company: COMPANY, rows: [{ ...own, state: "started", note: "no post out yet" }], hidden: {}, routines: claude }, brand).includes(`<small>no post out yet</small><small>${LATER}</small>`));
  assert.ok(setupCard({ company: COMPANY, rows: [{ ...own, state: "done" }], hidden: {}, routines: claude }, brand).includes(`Done: Social account and first post</span> · <span>Later: ${LATER}</span>`));
  // An open item that waits says what for; its "Not for us" stays
  const waits = setupCard({ company: COMPANY, rows: [{ item: "fix", why: "w", state: "open", note: "no visits this week to judge by" }], hidden: {}, routines: claude }, brand);
  assert.ok(waits.includes("<small>no visits this week to judge by</small>") && !waits.includes("<small>w</small>") && waits.includes(">Not for us<"));
});

await test("one Set up button: Claude's link fills the menu's words in, ChatGPT's too and copied, none connected: /start/ai; never the company's name or slug", () => {
  const html = setupCard({ company: COMPANY, rows: ROWS, hidden: HIDDEN, routines: claude }, brand);
  assert.equal((html.match(/>Set up</g) || []).length, 1);
  const said = q(html, /href="https:\/\/claude\.ai\/new\?q=([^"]+)"/);
  assert.equal(said, "Use Firmkit: set up the next items of my company's setup plan: WhatsApp, Booking page, Own domain. One at a time; show me the price and ask before anything that costs money.");
  assert.equal(said, setupPrompt(ROWS, brand));
  // (the why and the note aren't in it: the menu's words only)
  assert.ok(!said.includes("phone") && !said.includes("Meta"));
  assert.ok(setupPrompt(ROWS, BRANDS.openpolsia).startsWith("Use OpenPolsia: "));
  const gpt = setupCard({ company: COMPANY, rows: ROWS, hidden: HIDDEN, routines: chatgpt }, brand);
  assert.ok(gpt.includes('href="https://chatgpt.com/?prompt=') && gpt.includes(`data-copy="${escapeHtml(setupPrompt(ROWS, brand))}"`) && gpt.includes('data-ai="ChatGPT"'));
  assert.ok(setupCard({ company: COMPANY, rows: ROWS, hidden: {}, routines: { ...claude, clients: [] } }, brand).includes('<a class="cta" href="/start/ai">Set up</a>'));
  assert.ok(setupCard({ company: COMPANY, rows: ROWS, hidden: {} }, brand).includes('<button type="button" class="cta" data-copy="Use Firmkit'), "no AI known: copied");
  // The company's name and slug are nowhere in a link
  const page = companyPageHTML({ email: "a@example.com", company: co("Wild Gardens", "wild-gardens"), approvals: 0, step: "dms", routines: claude, setup: { rows: ROWS, hidden: HIDDEN }, brand });
  const link = q(page, /href="https:\/\/claude\.ai\/new\?q=([^"]+)"/);
  assert.ok(link.startsWith("Use Firmkit: set up") && !/wild|garden/i.test(link), link);
  // All done or later: the line only, no button, no list; no plan ([]): nothing
  const done = setupCard({ company: COMPANY, rows: ROWS.map((r) => (r.state === "later" ? r : { ...r, state: "done" as const })), hidden: HIDDEN, routines: claude }, brand);
  assert.ok(!done.includes("Set up<") && !done.includes("<ul") && done.includes("Done: Website live, Sign-up form works, WhatsApp, Booking page, Own domain"));
  assert.equal(setupCard({ company: COMPANY, rows: [], hidden: {}, routines: claude }, brand), "");
});

function co(name: string, slug: string, role = "owner") {
  return { id: "c1", name, slug, role, appsHost: `${slug}.firmkit.app`, address: `${slug}@firmkit.cloud`, apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any;
}

await test("the company page: the card in the Next line's place; a guard step keeps its Next line above it; not read in time: the Next line; a member: neither", () => {
  const setup = { rows: ROWS, hidden: HIDDEN };
  const page = (step: any, o: object = {}) => companyPageHTML({ email: "a@example.com", company: co("Wild Gardens", "wild-gardens"), approvals: 0, step, routines: claude, setup, brand, ...o });
  // An ordinary step: the card only
  const plain = page("dms");
  assert.ok(plain.includes('id="setup"') && !plain.includes('class="next"') && plain.includes('id="copied"'));
  assert.ok(plain.indexOf('id="setup"') < plain.indexOf("<h2>Addresses</h2>"), "where the Next line was");
  assert.ok(plain.includes("document.getElementById('copied')"), "the copy script is on the page");
  // A guard: its Next line, then the card
  assert.deepEqual([...CARD_GUARDS], ["connect", "live", "card", "payForm"]);
  for (const step of CARD_GUARDS) {
    const html = page(step);
    assert.ok(html.includes('class="next"') && html.includes('id="setup"') && html.indexOf('class="next"') < html.indexOf('id="setup"'), step);
  }
  assert.ok(page("payForm").includes("<b>Next:</b> Stripe still needs a few details."));
  // The plan not read in time: the Next line, as before
  const old = page("dms", { setup: null });
  assert.ok(old.includes('class="next"') && !old.includes('id="setup"'));
  // Not the owner: no card (the page has no Next line for them either)
  const member = page(null, { company: co("Wild Gardens", "wild-gardens", "member") });
  assert.ok(!member.includes('id="setup"') && !member.includes('class="next"'));
  // Orders without Stripe: the way to Stripe for a business elsewhere, under its item
  const orders = page("order", { setup: { rows: [{ item: "orders", state: "open" }], hidden: {} } });
  assert.ok(!orders.includes('class="next"') && /data-item="orders".*Business in another country\?/.test(orders));
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "setup-card-company.html"), page("payForm"));
});

const view = (o: object = {}) => ({
  company: { id: "c1", slug: "wild-gardens", name: "Wild Gardens" },
  others: [],
  open: ["pay", "social", "ideas", "voice"] as any[],
  allowSeen: false,
  confirmOn: true,
  voice: true,
  networks: [{ id: "bluesky", label: "Bluesky" }, { id: "linkedin", label: "LinkedIn" }],
  connected: [{ id: "x", label: "X" }],
  routines: claude,
  ...o
});

await test("/connect: the card with the rows' controls under their items (the networks, Get paid, the daily ideas, voice); a row the plan lacks below it; no plan: the rows", () => {
  const plan = { rows: [{ item: "payments", state: "open" }, { item: "socials", state: "started", note: "no post out yet" }, { item: "daily-ideas", state: "open" }, { item: "booking", state: "open" }] as PlanRow[], hidden: {} };
  const html = connectBody(view({ plan }), brand);
  assert.ok(html.includes('<h1 class="su-h">Set up Wild Gardens</h1>') && html.includes('id="setup"'));
  const item = (id: string) => html.slice(html.indexOf(`data-item="${id}"`), html.indexOf("</li>", html.indexOf(`data-item="${id}"`)));
  assert.ok(item("payments").includes('href="/get-paid?company=c1">Get paid</a>'));
  assert.ok(item("socials").includes('<form method="post" action="/connect" class="chips"><input type="hidden" name="company" value="c1">') && item("socials").includes('value="linkedin">LinkedIn</button>') && item("socials").includes("X</span>"));
  assert.ok(item("daily-ideas").includes('href="https://claude.ai/new?q=') && item("daily-ideas").includes("Turn on daily ideas"));
  assert.ok(!item("booking").includes("cta sec"));
  // Voice isn't in this plan: its row below the card, with its two halves
  const below = html.slice(html.indexOf('<div class="card su-card">'));
  assert.ok(html.indexOf('id="setup"') < html.indexOf('<div class="card su-card">'));
  assert.ok(below.includes('<span class="name">Voice</span>') && below.includes('href="/help?ai=claude#voice">Always allow</a>') && !below.includes("Payments") && !below.includes("Socials"));
  // Voice in the plan: under its item, nothing below
  const all = connectBody(view({ plan: { rows: [...plan.rows, { item: "voice", state: "started", note: "Confirm in the chat off" }], hidden: {} } }), brand);
  assert.ok(!all.includes('class="card su-card"') && /data-item="voice".*Always allow/.test(all));
  // Clicked away: no controls and no row below for it, its undo on the line
  const hidden = connectBody(view({ plan: { rows: [{ item: "socials", state: "later" }, { item: "booking", state: "open" }], hidden: { socials: "2026-12-26T00:00:00Z" } }, open: ["social"] }), brand);
  assert.ok(!hidden.includes('class="chips"') && !hidden.includes("su-card") && hidden.includes("Not for us: Social account and first post"));
  // No plan read: the four rows, as before
  const old = connectBody(view(), brand);
  assert.ok(!old.includes('id="setup"') && (old.match(/<li class="todo">/g) || []).length === 4 && old.includes(">Get paid</a>") && old.includes('class="chips"'));
  for (const b of [BRANDS.firmkit, BRANDS.openpolsia]) {
    const page = signedInPage({ title: "Set up", brand: b, email: "a@example.com", body: connectBody(view({ plan }), b), scripts: [], approvals: 0 });
    assert.ok(page.includes(".sc-done{") && page.includes(".su-plan{"), b.id);
    if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, `setup-card-connect-${b.id}.html`), page);
  }
});

// ---------- The real worker ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const exec = (q: string, args: any[]) => {
    if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
    return { success: true, results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0, last_row_id: 0 } };
  };
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = exec(q, args).results[0];
      return r ? (col ? r[col] : r) : null;
    },
    all: async () => exec(q, args),
    run: async () => exec(q, args),
    raw: async () => exec(q, args).results.map((r: any) => Object.values(r)),
    _exec: () => exec(q, args)
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => list.map((s) => s._exec()),
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
main.exec("PRAGMA foreign_keys = OFF");
const DB = d1(main);
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const one = (sql: string, ...args: any[]) => ({ ...(main.prepare(sql).all(...args) as any[])[0] });
const nowIso = new Date().toISOString();
for (const [id, email] of [
  ["u1", "ada@example.com"],
  ["u2", "bob@example.com"],
  ["u3", "cy@example.com"],
  ["u4", "dee@example.com"]
])
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, id, email, nowIso, nowIso);
run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Wild Gardens', 'wild-gardens', 'idea', ?, 1)`, nowIso);
run(`INSERT INTO company_app (company_id, name, live) VALUES ('c1', 'site', 1)`);
run(`UPDATE "company" SET setup_plan = ? WHERE id = 'c1'`, JSON.stringify([{ item: "site" }, { item: "booking", why: "customers book <b>by phone</b>" }, { item: "payments" }, { item: "phone" }]));
// Bob a member, Cy an admin, Dee in no team
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', ?)`, nowIso);
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u3', 'admin', ?)`, nowIso);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`, crypto.randomUUID(), new Date(Date.now() + 7 * 86400_000).toISOString(), token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: () => ({
    setupFacts: async () => ({ privacy: false, installable: false, newsletter: null }),
    secretsCard: async () => ({ secrets: [], owner: true, accountOn: false, shared: false }),
    mcpAccountNote: async () => {},
    fetch: async () => Response.json({ ok: true })
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(ORIGIN + path, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.7");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
globalThis.fetch = (async (input: any) => {
  throw new Error("no network in checks: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

const ada = await sessionCookie("u1");
const hide = (cookie: string, body: string, headers: Record<string, string> = {}) =>
  call(SETUP_HIDE_PATH, { method: "POST", body, headers: { cookie, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers } });
const hiddenNow = () => one(`SELECT setup_hidden FROM "company" WHERE id = 'c1'`).setup_hidden as string | null;

await test("the company page, served: the owner's Setup card from the stored plan (the why escaped), for a member none", async () => {
  const res = await call("/dashboard/wild-gardens", { headers: { cookie: ada } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('id="setup"'), html.slice(0, 400));
  assert.ok(html.includes('<span class="name">Booking page</span><small>customers book &lt;b&gt;by phone&lt;/b&gt;</small>') && html.includes("Done: Website live"));
  assert.ok(html.includes('name="item" value="booking"') && html.includes('name="item" value="phone"'));
  if (process.env.OP_SHOTS) writeFileSync(join(process.env.OP_SHOTS, "setup-card-served.html"), html);
  const bob = await (await call("/dashboard/wild-gardens", { headers: { cookie: await sessionCookie("u2") } })).text();
  assert.ok(!bob.includes('id="setup"'));
});

await test("Not for us, then undo: stored, the item reads later and is on the line with its undo; back to the page it came from", async () => {
  const res = await hide(ada, "company=c1&item=booking", { referer: ORIGIN + "/dashboard/wild-gardens" });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/dashboard/wild-gardens");
  assert.deepEqual(Object.keys(JSON.parse(hiddenNow()!)), ["booking"]);
  const html = await (await call("/dashboard/wild-gardens", { headers: { cookie: ada } })).text();
  assert.ok(!html.includes('data-item="booking"'), "not in the list");
  assert.match(html, /Not for us: Booking page <form[^>]*>(?:<input[^>]*>){2}<input type="hidden" name="undo" value="1">/);
  assert.ok(!q(html, /href="https:\/\/claude\.ai\/new\?q=([^"]+)"/).includes("Booking"), "not in the prompt");
  // From /connect: back there, with its company
  const back = await hide(ada, "company=c1&item=phone", { referer: ORIGIN + "/connect?company=wild-gardens" });
  assert.equal(back.headers.get("location"), "/connect?company=wild-gardens");
  // Another site's page as referer, or none: the company's page
  assert.equal((await hide(ada, "company=c1&item=phone&undo=1", { referer: "https://evil.example/dashboard/x" })).headers.get("location"), "/dashboard/wild-gardens");
  assert.equal((await hide(ada, "company=c1&item=booking&undo=1")).headers.get("location"), "/dashboard/wild-gardens");
  assert.equal(hiddenNow(), null, "both undone: nothing kept");
  const again = await (await call("/dashboard/wild-gardens", { headers: { cookie: ada } })).text();
  assert.ok(again.includes('data-item="booking"') && !again.includes("<span>Not for us: "), "back in the list");
  // Not an item of the menu: refused, nothing kept
  assert.equal((await hide(ada, "company=c1&item=teleport")).status, 400);
  assert.equal(hiddenNow(), null);
});

await test("not the owner refused (a member, an admin, a stranger), another site refused, signed out: to sign in", async () => {
  for (const u of ["u2", "u3", "u4"]) {
    const res = await hide(await sessionCookie(u), "company=c1&item=booking");
    assert.equal(res.status, 404, u);
  }
  assert.equal(hiddenNow(), null);
  const cross = await hide(ada, "company=c1&item=booking", { "sec-fetch-site": "cross-site" });
  assert.equal(cross.status, 403);
  const origin = await call(SETUP_HIDE_PATH, { method: "POST", body: "company=c1&item=booking", headers: { cookie: ada, "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" } });
  assert.equal(origin.status, 403);
  assert.equal(hiddenNow(), null);
  const out = await call(SETUP_HIDE_PATH, { method: "POST", body: "company=c1&item=booking", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" } });
  assert.ok([302, 303].includes(out.status) && /sign-in/.test(out.headers.get("location") || ""), String(out.status));
  assert.equal(hiddenNow(), null);
});

await test("/connect, served: the card with Get paid under payments; a hidden item's undo there too", async () => {
  const res = await call("/connect?company=wild-gardens", { headers: { cookie: ada } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('id="setup"') && /data-item="payments".*?href="\/get-paid\?company=c1">Get paid<\/a>/.test(html));
  await hide(ada, "company=c1&item=phone");
  assert.ok((await (await call("/connect?company=wild-gardens", { headers: { cookie: ada } })).text()).includes("Not for us: Phone number"));
  await hide(ada, "company=c1&item=phone&undo=1");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
