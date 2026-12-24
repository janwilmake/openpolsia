// Checks for the landing page and the start flow (src/platform/start-flow.ts,
// pages/landing.ts, pages/start-pages.ts, strings/): node scripts/check.mjs
// start. The real worker (src/worker.ts) with D1 on Node's SQLite; Resend
// and Google's token endpoint faked.
// Covered: the landing page's one button and its tags, on both brands;
// /start signed out (the sign-in page; nothing asked about a first company,
// the questions' old addresses and cookie of before 16 December 2026);
// signed in straight to which AI, also with a company; which AI, its install steps and links, on a phone too; waiting
// for the connection (the signed-in user's own only), the first message;
// back to the step where someone stopped; the languages: which one, their
// addresses and tags, crawlers, the menu, sign-in and its email; the draft hook's place; same-origin POSTs; the page's headers
// and script; the counts (bots out) and the numbers; every language has
// the same keys; it runs without its tables. Inside an app's own browser
// (X, Instagram ...: Google refuses there): which ones, the way out to the
// phone's browser with the first visit (once, 30 minutes, nothing in the
// address), the emailed link
// from there; real browsers unchanged. The dashboard's "Set up
// routines": which app a connection is, its link, its message.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setClock } from "./test-clock";
import worker from "../src/worker";
import { recordFunnel } from "../src/platform/paywall";
import { BUILT_TOOLS, CARRY_MINUTES, CARRY_PER_IP_HOUR, deviceOf, inAppOf, startFunnel, systemOf } from "../src/platform/start-flow";
import { classifyAgent } from "../src/capabilities/analytics/analytics";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { CLIENTS } from "../src/platform/pages/clients";
import { aiPageHTML, connectPageHTML, donePageHTML, signInStepHTML } from "../src/platform/pages/start-pages";
import { START_DRAFT, type StartDraftHooks } from "../src/platform/start-hooks";
import { SIGNUP_WORDS, TIP_CSS, brandSection, moneyByWeek, moneySection, onboardingSection, pieHTML, signupFunnelSection, sourceSlices, whoComesSection } from "../src/platform/pages/admin-metrics";
import { SIGNUP_STEPS, signupFunnel } from "../src/platform/signup-funnel";
import { WAYS, brandReport, cameIn, onboarding, onboardingRows, type Person } from "../src/platform/ways-in";
import type { Milestones } from "../src/platform/founder-step";
import { firstTouchHeader, recordSignupSource, sourceName } from "../src/platform/signup-source";
import { createHash } from "node:crypto";
import { pendingOnboarding } from "../src/platform/onboarding";
import { createCompanyRecord } from "../src/platform/companies";
import { placeOf } from "../src/platform/company-place";
import { EMAIL_TYPED } from "../src/platform/email-typed";
import { IN_APP_SOURCE } from "../src/platform/in-app";
import { JOIN_SCRIPT, PERSON_SCRIPT } from "../src/platform/pages/join";
import { SETTLE_MS, fieldCounts, janWelcome, noteNewSignup, waitlistForAdmin, waitlistPhone, waitlistTick, waitlistUrl } from "../src/platform/waitlist";
import { LANGS, LANG_CODES, browserLang, fill, landingPath, langTag, rich, type Lang } from "../src/platform/strings";
import { en } from "../src/platform/strings/en";
import { BRANDS, brandOfHost } from "../src/platform/brand";
import { linkNext } from "../src/platform/sign-in";
import { appOf, connectedClients, connectionApp, nameClient } from "../src/mcp/mcp-clients";
import { routinesButton, stepClient, turnOnMessage, turnOnUrl } from "../src/platform/pages/routines-button";

setClock(false);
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
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT, last_used_at TEXT)`);
for (const m of ["0001_auth", "0047_brand", "0013_daily_caps", "0046_signup_source", "0068_user_country", "0011_admin_access", "0010_alert_log", "0105_session_sign_in", "0038_mcp", "0050_mcp_grant_ref", "0051_onboarding", "0087_notices"]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
main.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));
main.exec(`CREATE TABLE funnel_event (user_id TEXT NOT NULL, kind TEXT NOT NULL, feature TEXT NOT NULL DEFAULT '', company_id TEXT, first_at TEXT NOT NULL, last_at TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, kind, feature))`);
const MIGRATION = readFileSync(join(ROOT, "migrations/0118_start_flow.sql"), "utf8");
main.exec(MIGRATION);
main.exec(readFileSync(join(ROOT, "migrations/0119_start_flow_company.sql"), "utf8"));
const DEVICES = readFileSync(join(ROOT, "migrations/0138_start_device_ref.sql"), "utf8");
main.exec(DEVICES);
const CARRY = readFileSync(join(ROOT, "migrations/0140_start_carry.sql"), "utf8");
main.exec(CARRY);
main.exec(`CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, added_by TEXT)`);
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
/** A page without its addresses for search engines, which name openpolsia.com
 *  on every host (site-seo.ts SEO_HOME): the canonical and hreflang links,
 *  og:url, JSON-LD urls. Any other mention of OpenPolsia is left in. */
const withoutSeoTags = (html: string) =>
  html.replace(/<link rel="canonical" href="https:\/\/openpolsia\.com[^"]*" \/>|<link rel="alternate" hreflang="[^"]+" href="https:\/\/openpolsia\.com[^"]*" \/>|<meta property="og:url" content="https:\/\/openpolsia\.com[^"]*" \/>|"(?:url|@id|item|mainEntityOfPage)":"https:\/\/openpolsia\.com[^"]*"/g, "");
const FIRMKIT = "https://firmkit.ai";
const inits: any[] = [];
/** Every get() of a company's object: whose, and with which options */
const gets: { id: string; opts: unknown }[] = [];
const env: any = {
  DB,
  COMPANY_DO: { idFromName: (id: string) => id, get: (id: string, opts?: unknown) => (gets.push({ id, opts }), { fetch: async (r: Request) => (inits.push(await r.json()), new Response("ok")) }) },
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  RESEND_API_KEY: "re_test",
  ADMIN_EMAILS: "admin@example.com",
  // The start flow's own steps; the waiting list's tests turn it on
  WAITLIST: "off",
  SIGNIN_RATE: { limit: async () => ({ success: true }) }
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
const mails: { to: string; subject: string; text: string; from?: string; replyTo?: string; html?: string }[] = [];
let googleIdToken = "";
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text, from: b.from, replyTo: b.reply_to, html: b.html });
    return Response.json({ id: "em_" + mails.length });
  }
  if (url === "https://oauth2.googleapis.com/token" && googleIdToken) return Response.json({ access_token: "ya29.test", id_token: googleIdToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const logs: string[] = [];
for (const k of ["log", "error"] as const) {
  const real = console[k];
  console[k] = (...a: unknown[]) => {
    if (!/^(ok  |FAIL)/.test(String(a[0]))) logs.push(a.map(String).join(" "));
    real(...a);
  };
}

/** A browser: its cookies, its user agent, its address (sign-in emails are
 *  limited per address), what it was redirected to */
let browsers = 0;
class Browser {
  ip = `203.0.113.${++browsers}`;
  jar = new Map<string, string>();
  seen: string[] = [];
  constructor(
    public ua = CHROME,
    public origin = ORIGIN,
    public asks = ""
  ) {}
  async req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    const url = new URL(path, this.origin);
    const headers: Record<string, string> = { "user-agent": this.ua, accept: "text/html", "sec-fetch-mode": "navigate", "cf-connecting-ip": this.ip, ...(this.asks ? { "accept-language": this.asks } : {}), ...init.headers };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    this.seen.push(url.pathname + url.search);
    const res = await worker.fetch(new Request(url, { redirect: "manual", ...init, headers }), env, ctx);
    await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (/Max-Age=0/i.test(c)) this.jar.delete(pair.slice(0, i));
      else this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
  get = (path: string) => this.req(path);
  post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    this.req(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers } });
  /** Redirects on our own site followed: where it ends, and the page */
  async go(path: string): Promise<{ path: string; html: string; res: Response }> {
    for (let i = 0; i < 8; i++) {
      const res = await this.get(path);
      const to = res.headers.get("location");
      if (!to) return { path, html: await res.text(), res };
      const u = new URL(to, this.origin);
      assert.equal(u.origin, this.origin);
      path = u.pathname + u.search;
    }
    throw new Error("too many redirects: " + this.seen.slice(-9).join(" > "));
  }
  async followed(res: Response) {
    const u = new URL(res.headers.get("location")!, this.origin);
    return this.go(u.pathname + u.search);
  }
}
/** The AIs a page lets you pick; off: the greyed-out ones */
const choices = (html: string, off = false) => [...html.matchAll(/name="ai" value="([a-z-]+)"( disabled)?/g)].filter((m) => !!m[2] === off).map((m) => m[1]);
const tokenIn = (text: string) => text.match(/token=([A-Za-z0-9]+)/)![1];
/** Sign in with an emailed link asked for on the sign-in page */
async function emailLink(b: Browser, email: string, next = "/start"): Promise<string> {
  const res = await b.post("/sign-in", { via: "email", email, next });
  assert.equal(res.status, 200);
  const mail = mails.at(-1)!;
  assert.equal(mail.to, email);
  return mail.text.match(/https:\/\/\S+\/sign-in\/link\S+/)![0];
}
async function openLink(b: Browser, link: string) {
  const u = new URL(link);
  return b.followed(await b.post("/sign-in/link", { token: u.searchParams.get("token")!, next: u.searchParams.get("next")! }));
}
async function signIn(b: Browser, email: string) {
  return openLink(b, await emailLink(b, email));
}
const userId = (email: string) => q(`SELECT id FROM "user" WHERE email = ?`, email)[0]?.id as string;
const onboardingOf = (email: string) => JSON.parse(q(`SELECT onboarding FROM "user" WHERE email = ?`, email)[0].onboarding || "null");
const flowOf = (email: string) => q(`SELECT * FROM start_flow WHERE user_id = ?`, userId(email))[0];
let grants = 0;
function grant(email: string, client: string, at = new Date().toISOString()) {
  const id = "g" + ++grants;
  const cols = q(`PRAGMA table_info(mcp_grant)`).filter((c) => c.notnull && !["id", "user_id", "client_id", "client_name", "created_at"].includes(c.name)).map((c) => c.name as string);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, client_id, client_name, created_at${cols.map((c) => ", " + c).join("")}) VALUES (?, ?, ?, ?, ?${cols.map(() => ", ''").join("")})`).run(id, userId(email), "client-" + client, client, at);
  return id;
}
const count = (step: string, detail = "") => Number(q(`SELECT COALESCE(SUM(n), 0) AS n FROM start_count WHERE step = ? AND detail = ?`, step, detail)[0].n);

// ---------- Visits by a channel's link ----------

await test("a channel's ?ref=: counted once per browser, people only, known tags only, at most so many a day; nothing of the visitor kept, no report changed", async () => {
  main.exec("DELETE FROM start_count; DELETE FROM daily_cap");
  const refs = () => q("SELECT detail, brand, lang, n FROM start_count WHERE step = 'ref' ORDER BY detail, brand").map((r) => ({ ...r }));
  const b = new Browser();
  await b.get("/?ref=makers-x");
  await b.get("/?ref=makers-x");
  await b.get("/pricing?ref=apps-hn");
  assert.deepEqual(refs(), [{ detail: "makers-x", brand: "openpolsia", lang: "en", n: 1 }], "the first visit only");
  // Any of our pages, also one that sends on to the sign-in, on both brands
  await new Browser().get("/?ref=makers-x");
  await new Browser(CHROME, FIRMKIT).get("/pricing?ref=makers-x");
  await new Browser().get("/blog?ref=apps-hn");
  await new Browser().get("/mcp?ref=grokmake");
  await new Browser().get("/sign-in?ref=coach-evening");
  await new Browser().get("/dashboard?ref=name-check");
  await new Browser().get("/start?ref=name-check");
  const all = [
    { detail: "apps-hn", brand: "openpolsia", lang: "en", n: 1 },
    { detail: "coach-evening", brand: "openpolsia", lang: "en", n: 1 },
    { detail: "grokmake", brand: "openpolsia", lang: "en", n: 1 },
    { detail: "makers-x", brand: "firmkit", lang: "en", n: 1 },
    { detail: "makers-x", brand: "openpolsia", lang: "en", n: 2 },
    { detail: "name-check", brand: "openpolsia", lang: "en", n: 2 }
  ];
  assert.deepEqual(refs(), all);
  // Not a channel's tag: invented, our other tags, capitals, other signs, too long, none
  for (const ref of ["bio", "evil-makers-x", "makers", "Makers-x", "makers-a%20b", "makers-x%0A", "makers-%3Cb%3E", "makers-a@b.nl", "makers-" + "x".repeat(34), ""]) await new Browser().get("/?ref=" + ref);
  await new Browser().get("/");
  // Not a person opening a page: a crawler, a script, a prefetch, a HEAD
  await new Browser("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)").get("/?ref=makers-x");
  await new Browser("curl/8.0").get("/?ref=makers-x");
  await new Browser().req("/?ref=makers-x", { headers: { "sec-fetch-mode": "cors" } });
  await new Browser().req("/?ref=makers-x", { headers: { "sec-purpose": "prefetch" } });
  await new Browser().req("/?ref=makers-x", { method: "HEAD" });
  assert.deepEqual(refs(), all);
  assert.ok(!/203\.0\.113|Mozilla/.test(JSON.stringify(q("SELECT * FROM start_count")) + JSON.stringify(q("SELECT * FROM daily_cap"))), "no address, no browser");
  // The day's limit: the page still opens
  main.exec("UPDATE daily_cap SET n = 5000 WHERE kind = 'ref_visit'");
  assert.equal((await new Browser().get("/?ref=makers-x")).status, 200);
  assert.deepEqual(refs(), all);
  // The reports on the same table don't see them (signupFunnel and brandReport: a 'ref' row in their own tests)
  const without = async () => JSON.stringify([await startFunnel(DB, 7), await fieldCounts(DB)]);
  const before = await without();
  main.exec("DELETE FROM start_count WHERE step = 'ref'");
  assert.equal(await without(), before);
  // Every page sets the first-visit cookie through firstVisit, or its visits aren't counted
  for (const f of ["worker.ts", "platform/sign-in.ts"]) assert.ok(!readFileSync(join(ROOT, "src", f), "utf8").includes("withFirstTouch"), f);
  main.exec("DELETE FROM start_count; DELETE FROM start_device; DELETE FROM daily_cap");
});

// ---------- The landing page ----------

await test("landing: one promise, the AIs, the website field (then the interview), Sign in; canonical and share tags; no script from elsewhere; both brands", async () => {
  const html = await (await new Browser().get("/")).text();
  // One button, and Start in the bar a phone keeps at the bottom once it scrolled out of view (Matt, 18 Dec 2026)
  assert.equal((html.match(/class="cta[ "]/g) || []).length, 2);
  assert.ok(html.includes('<div class="sticky-start" id="sticky-start"><a class="cta start" href="#w-url">Start<svg'), "back to the field");
  // Their social (or website) first (Jan, 19 Dec 2026; socials first 23 Dec), then sign in and the interview by their own AI (first-run.ts)
  assert.ok(html.includes('<form class="join" method="post" action="/waitlist"') && html.includes('<input type="hidden" name="to" value="interview">') && html.includes('<label for="w-url">Your Instagram, LinkedIn or TikTok (or website)</label>'), "the field");
  // What they get, no time asked here (Matt, 18 Dec: the time and the 7-day plan come later, in the interview)
  assert.ok(html.includes('<p class="snote">Sign in, and your AI shows where it can help your business most.</p>'));
  assert.ok(!/5 minutes|7-day plan/.test(html), "no time investment on the landing");
  assert.ok(!html.includes("Free to start") && html.includes('<div class="device">') && html.includes("Reply to Claude"), "the Claude app on a phone");
  assert.ok(!html.includes('href="/start"') && !html.includes("we-built-cloudflare") && !html.includes("How we built it"), "no Get started, no story link");
  assert.ok(html.includes("<h1>AI that runs your company <em>while you sleep</em></h1>"));
  // No way past the field: a social or website is always asked, to learn who they are (Jan, 23 Dec 2026)
  assert.ok(!html.includes('class="nobiz"') && !html.includes("Start with an idea"), "no idea link");
  assert.ok(html.includes('placeholder="instagram.com/yourname"'), "a social as the example");
  // The two apps as on a phone: their icons
  assert.match(html, /<p class="sub">Works with your <span class="app"><span class="ic" style="background:#000"><svg [^>]+><path [^>]+><\/svg><\/span>Grok Bot<\/span> or <span class="app"><span class="ic" style="background:#D97757"><svg [^>]+><path [^>]+><\/svg><\/span>Claude<\/span>\. Ready in minutes\.<\/p>/);
  assert.ok(html.includes('<a href="/dashboard" data-sign-in>Sign in</a>'));
  assert.ok(html.includes('<link rel="canonical" href="https://openpolsia.com/" />') && html.includes('property="og:title"'));
  // The longer line in the description and when shared
  const line = "Website, email, payments and customers, from the AI you already use.";
  assert.ok(html.includes(`<meta name="description" content="${line}" />`) && html.includes(`<meta property="og:description" content="${line}" />`));
  // The chat: Claude, the ask, the brand, the steps, networks it really posts to
  assert.ok(html.includes("Using OpenPolsia") && html.includes('<span class="site">rosebakery.com</span>') && html.includes("Scheduled Friday 9:00") && ["Cloudflare", "Stripe", "Email", "Instagram", "TikTok", "Snapchat", "LinkedIn", "X", "Threads"].every((n) => html.includes(`aria-label="${n}"`)) && html.includes('class="call"'));
  assert.ok(html.includes("prefers-reduced-motion"));
  assert.doesNotMatch(html, /\{\{|\{brand\}|\{grok\}|\{claude\}|<script[^>]+src=|<!--lp:/);
  const fk = await (await new Browser(CHROME, FIRMKIT).get("/")).text();
  assert.doesNotMatch(fk, /\{\{|\{brand\}/);
  assert.ok(fk.includes("Using Firmkit") && !fk.includes("Using OpenPolsia"));
  // Four scenes, a carousel: only the first shown without script (Jan, 18 Dec 2026: four, conversion added)
  assert.equal((html.match(/<section class="scene/g) || []).length, 4);
  assert.ok(html.includes('<section class="scene on" aria-roledescription="slide" aria-label="Example 1 of 4">') && (html.match(/aria-label="Example [234] of 4"[^>]*hidden>/g) || []).length === 3);
  // Each bar has its header, and is a button to its scene
  // What the owner gets, not a feature menu (Jan, 18 Dec 2026)
  const tabs = ["Take orders", "Stay in touch", "Sell more", "Get seen"];
  tabs.forEach((t, i) => assert.ok(new RegExp(`<button type="button" class="seg" aria-label="${t}, Example ${i + 1} of 4"[^>]*><span>${t}</span><i></i></button>`).test(html), t));
  assert.ok(html.includes('aria-live="polite"') && (html.match(/class="seg"/g) || []).length === 4 && !html.includes('class="prev"'));
  assert.ok(html.includes("Put my bakery online") && html.includes("Add payments for orders") && html.includes("Call · 2:14") && html.includes("Emailed to 5,233 people") && html.includes("Post this on our socials, Friday 9:00") && html.includes('<img class="photo" src="/landing/bread.webp" width="320" height="320" alt="A photo of fresh bread">'));
  // Scene 3: why people don't order, what changed, the example's number
  assert.ok(html.includes("Why aren't people ordering?") && html.includes("Most visitors leave at the menu") && html.includes("Order button now sticks at the top") && !html.includes("Testing both versions") && html.includes("<span>Orders this week</span><b>↑ 18%</b>"));
  assert.ok(html.includes("<span>Your site, done</span>") && html.includes("<span>Answers every comment for you</span>") && !html.includes("Keyword HI"));
  // The bars (with their headers) above the phone, not in it; no other caption or dots (a swipe moves the scene)
  const nav = html.indexOf('<div class="nav">'), dev = html.indexOf('<div class="device">');
  assert.ok(nav > 0 && nav < dev && !html.includes('class="cap"') && !html.includes("Your website in minutes"), "bars, phone");
  assert.ok(html.includes('root.addEventListener("pointermove"') && html.includes("function swipeTo(dir)"));
  // The newsletter's draft, and the demo site's address (not a link)
  assert.ok(html.includes('<div class="mailc seq">') && html.includes("To: 5,233 subscribers") && html.includes('data-wait=".b1"') && html.includes('Live on <span class="site">rosebakery.com</span>'));
  // The demo taps Send itself (Jan, 18 Dec 2026: almost no one taps it); nothing in the phone opens an overlay
  assert.ok(html.includes("later(1400, function () { if (waiting) waiting(); });") && html.includes(".mailc .b1.tap::after"));
  assert.ok(!/id="lpm"|<template id="t-(site|mail)"|class="modal"|openModal|Pre-order for Saturday|€6\.50/.test(html), "no overlay");
  assert.deepEqual([...html.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]), ["/landing/bread.webp"], "the page loads one photo");
  for (const f of ["site-hero", "croissant", "cinnamon", "buns", "mail-hero"]) assert.equal((await new Browser().get(`/landing/${f}.webp`)).headers.get("content-type") === "image/webp", false, f);
  const photo = await new Browser().get("/landing/bread.webp");
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get("content-type"), "image/webp");
  assert.ok((await photo.arrayBuffer()).byteLength < 20_000);
  assert.doesNotMatch(withoutSeoTags(fk).replaceAll("github.com/janwilmake/openpolsia", ""), /open ?polsia/i);
  // Its canonical on openpolsia.com, like every host's (site-seo.ts)
  assert.ok(fk.includes('<link rel="canonical" href="https://openpolsia.com/" />') && fk.includes('<meta property="og:url" content="https://openpolsia.com/" />'));
});

// ---------- The waiting list (waitlist.ts) ----------

const intro = (id: string) => q(`SELECT intro, links FROM founder_intro WHERE user_id = ?`, id)[0];
main.exec(readFileSync(join(ROOT, "migrations/0127_founder_intro.sql"), "utf8"));
for (const m of ["0151_waitlist_contact", "0163_waitlist_links_note", "0176_first_plan", "0177_plan_mail", "0179_welcome_lang", "0200_waitlist_signup_noted"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
const contact = (id: string) => q(`SELECT * FROM waitlist_contact WHERE user_id = ?`, id)[0];
const mailsTo = (to: string, from = 0) => mails.slice(from).filter((m) => m.to === to);
/** The 15-minute cron, once everyone had their ten minutes (waiting-test.ts has its tests) */
const welcomes = () => waitlistTick(env, Date.now() + SETTLE_MS + 1000);
/** GO on the home page: where it goes, and the browser's cookies after */
const go = (b: Browser, url: string, lang = "en") => b.post("/waitlist", { lang, op_hp: "", url });

await test("waiting list: GO keeps the address in this browser only, then sign-in, then the thank-you page with the link saved and the call block; Jan's welcome and the admins' note once; no AI step", async () => {
  const b = new Browser();
  await b.get("/?ref=bio");
  const before = mails.length;
  const res = await go(b, "  Rose-Bakery.example.com ");
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/sign-in?next=%2Fwaitlist%2Fthanks");
  assert.ok(!res.headers.get("location")!.includes("bakery"), "never in an address");
  assert.match(res.headers.get("set-cookie")!, /^__Host-op_waitlist=https%3A%2F%2Frose-bakery\.example\.com%2F; Path=\/; Max-Age=86400; HttpOnly; SameSite=Lax; Secure/);
  assert.equal(mails.length, before, "nothing sent yet");
  // Signed out, the thank-you page sends them to sign in
  assert.equal((await b.get("/waitlist/thanks")).headers.get("location"), "/sign-in?next=%2Fwaitlist%2Fthanks");
  const end = await openLink(b, await emailLink(b, "wl-wendy@example.com", "/waitlist/thanks"));
  assert.equal(end.path, "/waitlist/thanks");
  assert.ok(end.html.includes("You're on the waiting list.") && end.html.includes("We'll onboard people gradually and email you when it's your turn.") && end.html.includes('<a href="/">'));
  assert.ok(end.html.includes("<p>Got an idea? Once you're in, just tell your AI and it builds it.</p>"));
  assert.ok(end.html.includes('name="robots" content="noindex"'));
  const id = userId("wl-wendy@example.com");
  assert.deepEqual(JSON.parse(intro(id).links), ["https://rose-bakery.example.com/"]);
  assert.equal(intro(id).intro, null);
  assert.ok(!b.jar.has("__Host-op_waitlist"), "the cookie ends");
  assert.equal(q(`SELECT ref FROM signup_source WHERE user_id = ?`, id)[0]?.ref, "bio", "where they came from");
  assert.equal(q(`SELECT COUNT(*) AS n FROM start_flow WHERE user_id = ?`, id)[0].n, 0, "not in the start flow: no AI to connect");
  // Once, after the page: the admins' note; by the cron, Jan's welcome (plain text, from Jan, replies to Jan)
  await welcomes();
  assert.equal(mails.length, before + 3, "the sign-in link, Jan's welcome, the admins' note");
  const welcome = mailsTo("wl-wendy@example.com", before).at(-1)!;
  assert.equal(welcome.subject, "hey from jan");
  assert.equal(welcome.from, "Jan <jan@openpolsia.com>");
  assert.equal(welcome.replyTo, "jan@firmkit.ai");
  assert.match(welcome.html, /<a href="https:\/\/openpolsia\.com\/call">grab a time here<\/a>/, "the words are the links");
  assert.doesNotMatch(welcome.html, /<img|<table|el-/, "a plain letter");
  assert.equal(
    welcome.text,
    "Hey,\n\nJan here, the guy behind OpenPolsia. Saw you signed up and left rose-bakery.example.com, thanks!\n\nCurious what you're working on. Easiest is a quick call: grab a time here https://openpolsia.com/call, or leave your number here https://openpolsia.com/waitlist/call and I'll ring you.\n\nRather start right away? Let your own AI build your business with you: https://openpolsia.com/start/interview\n\nCheers,\nJan\n"
  );
  const note = mailsTo("admin@example.com", before).at(-1)!;
  assert.match(note.subject, /^New sign-up: /);
  assert.ok(note.text!.includes("wl-wendy@example.com") && note.text!.includes("Links: https://rose-bakery.example.com/") && note.text!.includes("Campaign: ref bio") && !note.text!.includes("Phone:"));
  assert.ok(note.html!.includes('<a href="https://rose-bakery.example.com/" rel="noopener nofollow ugc">rose-bakery.example.com</a>'));
  assert.ok(contact(id).welcome_at && contact(id).notified_at && contact(id).phone === null);
  // The call block: a number for Jan, or a time on /call
  assert.ok(end.html.includes('<form class="call" method="post" action="/waitlist/phone">') && end.html.includes("Want to chat? Leave your number and I'll call you.") && end.html.includes("Only used to call you.") && end.html.includes('<a href="/call">Or pick a time</a>'));
  assert.ok(end.html.includes(`<label class="ok"><input type="checkbox" name="record" value="1" required> I&#39;m OK with the call being recorded, so Jan can follow up properly.</label>`) || end.html.includes(`<label class="ok"><input type="checkbox" name="record" value="1" required> I'm OK with the call being recorded, so Jan can follow up properly.</label>`), "the recording box, unticked, required");
  assert.ok(!logs.some((l) => l.includes("rose-bakery")), "the address is never logged");
  // Again: the same page, the new one behind the first
  await go(b, "second.example");
  assert.equal((await b.go("/waitlist/thanks")).path, "/waitlist/thanks");
  assert.deepEqual(JSON.parse(intro(id).links), ["https://rose-bakery.example.com/", "https://second.example/"]);
  assert.equal(mails.length, before + 3, "no second welcome or note");
  // /start still works for them (with the list off here: which AI)
  assert.equal((await b.go("/start")).path, "/start/ai");
});

await test("the home page's field: sign-in, then the interview with the address kept once, in the first message with the account's email; also by the emailed link in another browser; a door page's form as before", async () => {
  const home = (b: Browser, url: string, h: Record<string, string> = {}) => b.post("/waitlist", { lang: "en", op_hp: "", to: "interview", url }, h);
  const starts = () => count("start", "interview");
  const b = new Browser();
  const n = starts();
  const res = await home(b, "hf-rose.example");
  assert.deepEqual([res.status, res.headers.get("location")], [303, "/sign-in?next=%2Fstart%2Finterview"], "never the address in it");
  assert.equal(starts(), n + 1, "the funnel's Start");
  assert.deepEqual(await (await home(new Browser(), "hf-x.example", { accept: "application/json" })).json(), { ok: true, next: "/start/interview" }, "the page's script: where the window goes on to");
  const m2 = starts();
  await home(new Browser(), "hf-y.example", { "sec-fetch-site": "" });
  assert.equal(starts(), m2, "not from our page: no Start");
  const end = await openLink(b, await emailLink(b, "hf-rose@example.com", "/start/interview"));
  assert.equal(end.path, "/start/interview");
  const id = userId("hf-rose@example.com");
  assert.deepEqual(JSON.parse(intro(id).links), ["https://hf-rose.example/"]);
  await b.get("/start/interview");
  assert.ok(!b.jar.has("__Host-op_waitlist"), "the cookie ends");
  const to = decodeURIComponent((await b.get("/start/interview/go/claude")).headers.get("location")!);
  assert.ok(to.includes("\n\nMy website or social: https://hf-rose.example/\nMy OpenPolsia account: hf-rose@example.com\n\n"), to);
  // Another browser: from the server, by the link's token
  const a = new Browser();
  await home(a, "hf-otto.example");
  const link = await emailLink(a, "hf-otto@example.com", "/start/interview");
  assert.ok(!link.includes("hf-otto.example"));
  assert.equal((await openLink(new Browser(IPHONE), link)).path, "/start/interview");
  assert.deepEqual(JSON.parse(intro(userId("hf-otto@example.com")).links), ["https://hf-otto.example/"]);
  // Signed in already: straight on, behind the first one
  assert.equal((await home(b, "hf-two.example")).headers.get("location"), "/start/interview");
  await b.get("/start/interview");
  assert.deepEqual(JSON.parse(intro(id).links), ["https://hf-rose.example/", "https://hf-two.example/"]);
  // Not an address: the page again, its form still for the interview; a door page's for the waiting list
  assert.ok((await (await home(new Browser(), "nothing")).text()).includes('name="to" value="interview"'));
  assert.ok(!(await (await go(new Browser(), "nothing")).text()).includes('name="to"'));
});

await test("waiting list: the emailed link opened in another browser keeps the address and the first visit (on the server, never in the link); once", async () => {
  const a = new Browser();
  await a.get("/?ref=x-post");
  await go(a, "wl-other.example/menu");
  const link = await emailLink(a, "wl-otto@example.com", "/waitlist/thanks");
  assert.ok(!/wl-other/.test(link) && !/wl-other/.test(mails.at(-1)!.text), "not in the link or the email");
  const row = q(`SELECT identifier, value FROM "verification" WHERE identifier LIKE 'waitlist:%'`).at(-1);
  assert.match(row.identifier, /^waitlist:[0-9a-f]{64}$/);
  const b = new Browser(IPHONE);
  const end = await openLink(b, link);
  assert.equal(end.path, "/waitlist/thanks");
  const id = userId("wl-otto@example.com");
  assert.deepEqual(JSON.parse(intro(id).links), ["https://wl-other.example/menu"]);
  assert.equal(q(`SELECT ref FROM signup_source WHERE user_id = ?`, id)[0]?.ref, "x-post", "the first visit's ?ref");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier = ?`, row.identifier)[0].n, 0, "used up");
  // An old account (made long ago, no source yet): the link's address, but never its ?ref
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, '', ?, 1, ?, ?)`).run("u-wl-old", "wl-old@example.com", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");
  const o = new Browser();
  await o.get("/?ref=stamp");
  await go(o, "old.example");
  const lo = await emailLink(o, "wl-old@example.com", "/waitlist/thanks");
  const uo = new URL(lo);
  await new Browser().post("/sign-in/link", { token: uo.searchParams.get("token")!, next: uo.searchParams.get("next")! });
  assert.equal(q(`SELECT COUNT(*) AS n FROM signup_source WHERE user_id = 'u-wl-old'`)[0].n, 0, "no source stamped on an old account");
  assert.deepEqual(JSON.parse(intro("u-wl-old").links), ["https://old.example/"]);
  // Someone already in: nothing written from a link either
  const c = new Browser();
  await signIn(c, "wl-busy@example.com");
  main.prepare(`INSERT INTO "company" (id, user_id, name) VALUES (?, ?, ?)`).run("co-wl-busy", userId("wl-busy@example.com"), "Busy Co");
  const d = new Browser();
  await go(d, "busy.example");
  const l2 = await emailLink(d, "wl-busy@example.com", "/waitlist/thanks");
  const u2 = new URL(l2), e = new Browser();
  assert.equal((await e.post("/sign-in/link", { token: u2.searchParams.get("token")!, next: u2.searchParams.get("next")! })).headers.get("location"), `${ORIGIN}/waitlist/thanks`);
  assert.equal(intro(userId("wl-busy@example.com")), undefined);
});

await test("waiting list: Firmkit and Dutch; signed in already, straight to the thank-you page; Google too", async () => {
  const nl = new Browser(CHROME, FIRMKIT, "nl-NL,nl;q=0.9");
  await signIn(nl, "wl-nina@example.com");
  const res = await go(nl, "https://www.instagram.com/rosebakery", "nl");
  assert.equal(res.headers.get("location"), "/waitlist/thanks");
  const t = await nl.go("/waitlist/thanks");
  assert.equal(t.path, "/waitlist/thanks");
  assert.ok(t.html.includes(LANGS.nl.landing.thanksTitle), t.html.slice(0, 600));
  assert.ok(!/open ?polsia/i.test(t.html), t.html);
  assert.deepEqual(JSON.parse(intro(userId("wl-nina@example.com")).links), ["https://www.instagram.com/rosebakery"]);
  await welcomes();
  // Jan's welcome in the page's language (Dutch), in Firmkit's name, from Firmkit's mail domain, the call on firmkit.ai
  const nw = mailsTo("wl-nina@example.com").find((m) => m.subject === "hoi van jan")!;
  assert.equal(nw.from, "Jan <jan@firmkit.ai>");
  assert.ok(nw.text.includes("de maker van Firmkit. Ik zag dat je je hebt aangemeld en www.instagram.com/rosebakery hebt achtergelaten, dank je!") && nw.text.includes("https://firmkit.ai/call, of laat hier je nummer achter https://firmkit.ai/waitlist/call") && !/open ?polsia/i.test(nw.text));
  assert.ok(t.html.includes(LANGS.nl.landing.callAsk) && t.html.includes('href="/call"'));
  // Google: back to the thank-you page
  const g = new Browser();
  await go(g, "x.com/wl_gina");
  const out = await g.post("/sign-in", { via: "google", next: "/waitlist/thanks" });
  const to = new URL(out.headers.get("location")!);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  googleIdToken = `${b64({ alg: "RS256" })}.${b64({ iss: "https://accounts.google.com", aud: "google-client", sub: "g-wl-gina", email: "wl-gina@example.com", email_verified: true, name: "Gina", iat: now, exp: now + 3600, nonce: to.searchParams.get("nonce") ?? undefined })}.sig`;
  const end = await g.followed(await g.get(`/api/auth/callback/google?code=c9&state=${encodeURIComponent(to.searchParams.get("state")!)}`));
  assert.equal(end.path, "/waitlist/thanks");
  assert.deepEqual(JSON.parse(intro(userId("wl-gina@example.com")).links), ["https://x.com/wl_gina"]);
  await welcomes();
  assert.ok(mailsTo("wl-gina@example.com").find((m) => m.subject === "hey from jan")!.text.startsWith("Hey Gina,\n\n"), "the first name from Google");
});

await test("waiting list: a phone number for Jan, checked loosely, kept, the admins told of the first number only, within a daily cap; 5 numbers a day; shown to the admins only; old accounts get no welcome", async () => {
  assert.equal(waitlistPhone(" +31 (0)6-12 34.56 78 "), "+310612345678");
  assert.equal(waitlistPhone("0031 6 1234 5678"), "+31612345678");
  assert.equal(waitlistPhone("06 12345678"), "0612345678");
  for (const bad of ["", "abc", "12345", "+1 234 567 890 123 456", "06 1234 abcd", "x".repeat(40)]) assert.equal(waitlistPhone(bad), null, bad);
  const b = new Browser();
  await go(b, "wl-phil.example");
  await openLink(b, await emailLink(b, "wl-phil@example.com", "/waitlist/thanks"));
  const id = userId("wl-phil@example.com");
  const before = mails.length;
  // Not a number: the form again, with what they typed and what to fix
  const bad = await b.post("/waitlist/phone", { lang: "en", phone: "call me maybe", record: "1" });
  assert.equal(bad.status, 400);
  const badHtml = await bad.text();
  assert.ok(badHtml.includes(en.landing.badPhone) && badHtml.includes('value="call me maybe"'));
  assert.equal(contact(id).phone, null);
  // A number without the recording box: refused, nothing kept
  const noOk = await b.post("/waitlist/phone", { lang: "en", phone: "06 12-34 (56) 78" });
  assert.equal(noOk.status, 400);
  const noOkHtml = await noOk.text();
  assert.ok(noOkHtml.includes(en.landing.callNeedOk) && noOkHtml.includes('value="06 12-34 (56) 78"'));
  assert.equal(contact(id).phone, null);
  assert.equal(mailsTo("admin@example.com", before).length, 0);
  // With it: the number and the OK kept, the admins told, the page says Jan will call
  const ok = await b.post("/waitlist/phone", { lang: "en", phone: "06 12-34 (56) 78", record: "1" });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), "/waitlist/thanks");
  assert.equal(contact(id).phone, "0612345678");
  assert.ok(contact(id).consented_at && contact(id).consented_at === contact(id).phone_at);
  assert.equal(contact(id).consent_text, "I'm OK with the call being recorded, so Jan can follow up properly.");
  // Their sign-up's note is still to come (the cron, ten minutes after the page): the number is in it, no note of its own
  const notesOf = () => mailsTo("admin@example.com", before).filter((m) => m.text!.includes("wl-phil@example.com"));
  assert.equal(notesOf().length, 0, "not at once");
  await welcomes();
  const note = notesOf();
  assert.equal(note.length, 1);
  assert.match(note[0].subject, /^New sign-up: /);
  assert.ok(note[0].text!.includes("Phone: 0612345678 (recording OK)") && note[0].text!.includes("Links: https://wl-phil.example/"));
  const page = await b.go("/waitlist/thanks");
  assert.ok(page.html.includes("Got it, I'll call you on 0612345678.") && !page.html.includes('action="/waitlist/phone"') && page.html.includes('<a href="/call">Or pick a time</a>'));
  // The same number again: no second note; another site's form: refused; signed out: home
  await b.post("/waitlist/phone", { lang: "en", phone: "0612345678", record: "1" });
  assert.equal(notesOf().length, 1);
  assert.equal((await b.post("/waitlist/phone", { phone: "0699999999", record: "1" }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await new Browser().post("/waitlist/phone", { phone: "0699999999", record: "1" })).headers.get("location"), "/");
  // /waitlist/call (the welcome email's link): the same block, signed in first
  assert.equal((await new Browser().get("/waitlist/call")).headers.get("location"), "/sign-in?next=%2Fwaitlist%2Fcall");
  assert.ok((await b.go("/waitlist/call")).html.includes("Got it, I'll call you on 0612345678."));
  const fresh = new Browser();
  await go(fresh, "wl-cleo.example");
  await openLink(fresh, await emailLink(fresh, "wl-cleo@example.com", "/waitlist/thanks"));
  const viaMail = await openLink(new Browser(), await emailLink(new Browser(), "wl-cleo@example.com", "/waitlist/call"));
  assert.equal(viaMail.path, "/waitlist/call");
  assert.ok(viaMail.html.includes('action="/waitlist/phone"') && viaMail.html.includes('name="record"'));
  assert.equal(contact(id).phone, "0612345678");
  // The admins' list has it; a signed-in founder's /admin doesn't answer
  const row = (await waitlistForAdmin(DB)).find((r) => r.email === "wl-phil@example.com")!;
  assert.equal(row.phone, "0612345678");
  assert.ok(row.consented_at && row.consent_text!.startsWith("I'm OK with the call being recorded"));
  assert.deepEqual(row.links, ["https://wl-phil.example/"]);
  // ... and when they accepted the terms, if they did (terms-versions.ts)
  assert.deepEqual([row.terms_at, row.terms_version], [null, null]);
  main.prepare(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES ('2026-12-01', '2026-12-01T00:00:00.000Z', 'x', 'y', '')`).run();
  main.prepare(`INSERT INTO user_terms (user_id, version_id, status, how, at) VALUES (?, '2099-01-01', 'notified', 'notice', '2099-01-01')`).run(id);
  const signed = new Browser();
  const u = new URL(await emailLink(signed, "wl-phil@example.com", "/waitlist/thanks"));
  await signed.post("/sign-in/link", { token: u.searchParams.get("token")!, next: "/waitlist/thanks", agreed: "1" });
  const now = (await waitlistForAdmin(DB)).find((r) => r.email === "wl-phil@example.com")!;
  assert.equal(now.terms_version, "2026-12-01");
  assert.ok(Math.abs(Date.parse(now.terms_at!) - Date.now()) < 60_000);
  assert.ok(!(await waitlistForAdmin(DB)).some((r) => r.email === "wl-busy@example.com"), "someone already in isn't waiting");
  const peek = await b.req("/admin/api/waitlist", { headers: { accept: "application/json" } });
  assert.notEqual(peek.status, 200);
  assert.ok(!(await peek.text()).includes("0612345678"));
  // An account older than a day: no welcome, no note
  const n = mails.length;
  await noteNewSignup(env, { id: "u-wl-old", email: "wl-old@example.com", name: "Old", createdAt: "2025-01-01T00:00:00.000Z" }, BRANDS.openpolsia);
  assert.equal(mails.length, n);
  assert.equal(contact("u-wl-old"), undefined);
  // A changed number: kept, no second note; at most 5 numbers a person a day, then the kept one stays
  const notes = mailsTo("admin@example.com").length;
  for (const n of ["0611111112", "0611111113", "0611111114", "0611111115"]) assert.equal((await b.post("/waitlist/phone", { lang: "en", phone: n, record: "1" })).status, 303);
  assert.equal(contact(id).phone, "0611111115");
  await b.post("/waitlist/phone", { lang: "en", phone: "0611111116", record: "1" });
  assert.equal(contact(id).phone, "0611111115", "the sixth number of the day isn't taken");
  assert.equal(mailsTo("admin@example.com").length, notes, "no note for a changed number");
  // No table yet (the code before its migration): said on the page, not dropped
  main.prepare(`DELETE FROM daily_cap WHERE kind = ?`).run(`waitlist_phone:${id}`);
  main.exec(`ALTER TABLE waitlist_contact RENAME TO waitlist_contact_away`);
  const lost = await b.post("/waitlist/phone", { lang: "en", phone: "0622222222", record: "1" });
  main.exec(`ALTER TABLE waitlist_contact_away RENAME TO waitlist_contact`);
  assert.equal(lost.status, 503);
  assert.ok((await lost.text()).includes(en.landing.callFailed));
  // The admins' notes stop at 200 a day; the welcome still goes, the list still has them
  const day = new Date().toISOString().slice(0, 10);
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'waitlist_admin_note', 200) ON CONFLICT(day, kind) DO UPDATE SET n = 200`).run(day);
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-wl-many', 'Max', 'wl-many@example.com', 1, ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
  const m0 = mails.length;
  await noteNewSignup(env, { id: "u-wl-many", email: "wl-many@example.com", name: "Max", createdAt: new Date() }, BRANDS.openpolsia);
  await waitlistTick(env, Date.now() + SETTLE_MS + 1000);
  assert.deepEqual(mails.slice(m0).filter((m) => m.to === "admin@example.com").map((m) => m.subject), [], "no note");
  assert.ok(contact("u-wl-many").notified_at && contact("u-wl-many").signup_noted_at, "claimed: not noted later either");
  assert.ok((await waitlistForAdmin(DB)).some((r) => r.email === "wl-many@example.com"));
  main.prepare(`DELETE FROM daily_cap WHERE kind = 'waitlist_admin_note'`).run();
  assert.ok(janWelcome(BRANDS.openpolsia, "<b>Eve</b>", null).text.startsWith("Hey,\n\nJan here, the guy behind OpenPolsia. Saw you signed up, cool!"), "only a plain first name; no link: no 'with'");
});

await test("waiting list: someone already in (a company, or an AI connected) goes to the dashboard; nothing written", async () => {
  const b = new Browser();
  await signIn(b, "wl-owner@example.com");
  main.prepare(`INSERT INTO "company" (id, user_id, name) VALUES (?, ?, ?)`).run("co-wl-owner", userId("wl-owner@example.com"), "Owner Co");
  const res = await go(b, "owner.example");
  assert.equal(res.headers.get("location"), "/waitlist/thanks");
  const t = await b.get("/waitlist/thanks");
  assert.equal(t.headers.get("location"), "/dashboard");
  assert.match(t.headers.getSetCookie().join(), /op_waitlist=; .*Max-Age=0/);
  assert.equal(intro(userId("wl-owner@example.com")), undefined);
  const c = new Browser();
  await signIn(c, "wl-connected@example.com");
  grant("wl-connected@example.com", "Claude");
  await go(c, "connected.example");
  assert.equal((await c.get("/waitlist/thanks")).headers.get("location"), "/dashboard");
  assert.equal(intro(userId("wl-connected@example.com")), undefined);
});

await test("waiting list: social profiles and http are taken as https; nonsense and long fields get the form again; bots, other sites and GET change nothing", async () => {
  for (const [given, want] of [
    ["x.com/rosebakery", "https://x.com/rosebakery"],
    ["linkedin.com/in/rose-baker", "https://linkedin.com/in/rose-baker"],
    ["tiktok.com/@rosebakery", "https://tiktok.com/@rosebakery"],
    ["http://rosebakery.example", "https://rosebakery.example/"],
    // "@name" as most people mean it
    ["@rosebakery", "https://instagram.com/rosebakery"],
    [" @rose.bakery_1 ", "https://instagram.com/rose.bakery_1"]
  ] as const) assert.equal(waitlistUrl(given), want, given);
  for (const url of ["not a url", "@rose bakery", "@.rosebakery", "@rose..bakery", "@rosebakery/x", "javascript:alert(1)", "ftp://example.com", "example.com/" + "a".repeat(400), "", "localhost", "https://user:pw@example.com"]) {
    const res = await go(new Browser(), url);
    assert.equal(res.status, 400, url);
    const html = await res.text();
    assert.ok(html.includes(`<p class="err" id="w-err" role="alert" data-email="${en.landing.isEmail}">${en.landing.badUrl}</p>`), url);
    assert.equal(res.headers.get("set-cookie"), null, url);
  }
  // Checked as sent, never cut first: 300 characters that would pass cut are refused
  const long = "example.com/" + "a".repeat(290) + " " + "b".repeat(50);
  assert.equal((await go(new Browser(), long)).status, 400);
  // What they typed comes back, escaped
  const back = await (await go(new Browser(), '"><b>x')).text();
  assert.ok(back.includes('value="&quot;&gt;&lt;b&gt;x"'));
  // A bot fills the hidden field: home, nothing kept
  const bot = await new Browser().post("/waitlist", { op_hp: "Bot", url: "spam.example" });
  // A name field autofill knows is no honeypot: a person's name there changes nothing
  assert.equal((await new Browser().post("/waitlist", { name: "Ada", url: "ada.example" })).headers.get("location"), "/sign-in?next=%2Fwaitlist%2Fthanks");
  assert.deepEqual([bot.status, bot.headers.get("location"), bot.headers.get("set-cookie")], [303, "/", null]);
  // Only from our own pages, only POST
  assert.equal((await new Browser().post("/waitlist", { url: "x.example" }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await new Browser().get("/waitlist")).headers.get("location"), "/");
  // A cookie made by hand is checked again
  const h = new Browser();
  await signIn(h, "wl-hand@example.com");
  h.jar.set("__Host-op_waitlist", encodeURIComponent("javascript:alert(1)"));
  assert.equal((await h.go("/waitlist/thanks")).path, "/waitlist/thanks");
  assert.equal(intro(userId("wl-hand@example.com")), undefined);
});

const INSTAGRAM = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 400.0.0.0";

await test("the website field: an email address is refused (no way on with it), never a link, never kept, never in an address; the page says so in red; counted without it", async () => {
  main.prepare(`DELETE FROM start_count WHERE step = 'field'`).run();
  const mail = "rose.baker@example.com";
  for (const typed of [mail, " " + mail + " ", "mailto:" + mail]) {
    const b = new Browser();
    const res = await b.post("/waitlist", { url: typed, lang: "nl" });
    assert.equal(res.status, 400);
    assert.deepEqual([res.headers.get("location"), res.headers.get("set-cookie")], [null, null]);
    const html = await res.text();
    assert.ok(html.includes(`<p class="err" id="w-err" role="alert" data-email="${LANGS.nl.landing.isEmail}">${LANGS.nl.landing.isEmail}</p>`), "refused, in their language");
    assert.ok(new RegExp(`<input id="w-url"[^>]* value="${typed.trim()}" aria-invalid="true"`).test(html) && html.includes('name="was" value="counted"'), "red, with what they typed");
    assert.ok(!html.includes("w-mail") && !html.includes('value="other"'), "no way on with the address");
  }
  assert.equal(waitlistUrl(mail), null);
  // Theirs as typed, on either brand
  const own = await (await new Browser(CHROME, FIRMKIT).post("/waitlist", { url: "eve@openpolsia.com" })).text();
  assert.ok(own.includes('value="eve@openpolsia.com" aria-invalid="true"'));
  // The script: GO off and Enter stopped while an email address is in it, the same words
  assert.ok(JOIN_SCRIPT.includes("b.disabled = is") && JOIN_SCRIPT.includes('err.getAttribute("data-email")') && /if \(look\(\)\) \{\s*e\.preventDefault\(\)/.test(JOIN_SCRIPT) && !JOIN_SCRIPT.includes("w-mail"));
  // With Accept: application/json (the page's script): said without the address
  const b = new Browser();
  const js = (form: Record<string, string>, headers: Record<string, string> = {}) => b.post("/waitlist", form, { accept: "application/json", ...headers });
  const no = await js({ url: mail });
  assert.deepEqual([no.status, await no.json(), no.headers.get("set-cookie")], [400, { email: true, error: en.landing.isEmail }, null]);
  // On with it: the sign-in page, Other open with the address, back to the waiting list; from a POST, so in no web address
  const page = await b.post("/sign-in", { via: "other", field: "email", next: "/waitlist/thanks", email: mail });
  assert.deepEqual([page.status, page.headers.get("location"), page.headers.get("cache-control")], [200, null, "no-store"]);
  const html = await page.text();
  assert.ok(html.includes('<details class="other" open>') && html.includes(`value="${mail}"`) && html.includes('<input type="hidden" name="field" value="email">') && !html.includes('role="alert"'));
  assert.match(await (await b.post("/sign-in", { via: "other", next: "//evil.example", email: '"><script>' })).text(), /name="next" value="\/dashboard"[^]*value="&quot;&gt;&lt;script&gt;"/);
  // In an app's browser, where that page's Google doesn't work: the link at once
  const before = mails.length;
  const ig = await new Browser(INSTAGRAM).post("/sign-in", { via: "other", field: "email", next: "/waitlist/thanks", email: "rose.ig@example.com" });
  assert.ok(ig.status === 200 && mails.length === before + 1 && mails.at(-1)!.to === "rose.ig@example.com");
  assert.equal((await b.post("/sign-in", { via: "email", field: "email", next: "/waitlist/thanks", email: mail })).status, 200);
  // A link after an email: what helped
  await js({ seen: "email" });
  assert.deepEqual(await (await js({ url: "@rosebakery", was: "counted" })).json(), { ok: true });
  assert.equal(decodeURIComponent(b.jar.get("__Host-op_waitlist")!), "https://instagram.com/rosebakery", "kept in the cookie, as before");
  assert.deepEqual(await (await js({ url: "rosebakery.example", was: "email" })).json(), { ok: true });
  const bad = await js({ url: "nothing" });
  assert.deepEqual([bad.status, await bad.json()], [400, { error: en.landing.badUrl }]);
  const counted = await fieldCounts(env.DB);
  assert.deepEqual(counted, { go: 2, handle: 1, email: 7, "email-link": 2, "email-signin": 2, asked: 0 });
  // A robot counts nothing; another site can't
  await new Browser("curl/8").post("/waitlist", { url: mail });
  assert.equal((await js({ seen: "email" }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.deepEqual(await fieldCounts(env.DB), counted);
  assert.ok(!JSON.stringify(q(`SELECT * FROM start_count`)).includes("rose.baker") && !JSON.stringify(q(`SELECT * FROM founder_intro`)).includes("rose.baker"), "no address kept");
  // Signed in: straight on
  await signIn(b, "wl-json@example.com");
  assert.deepEqual(await (await js({ url: "wl-json.example" })).json(), { go: "/waitlist/thanks" });
});

await test("the sign-in window: the sign-in page's own choices, on the home page (six languages) and every door with the form; its script asks nothing before GO", async () => {
  const b = new Browser();
  const only = (html: string) => html.slice(html.indexOf('<form method="post" action="/sign-in" class="choices">'), html.indexOf("</form>", html.indexOf('<p class="agree">')))
    .replace(/<input type="hidden" name="(next|field|way)"[^>]*>/g, "");
  for (const lang of Object.keys(LANGS) as Lang[]) {
    const html = await (await b.get(lang === "en" ? "/?lang=en" : "/" + lang)).text().then((t) => t || b.go("/").then((p) => p.html));
    const s = LANGS[lang];
    const win = html.match(/<dialog class="si"[\s\S]*?<\/dialog>/)![0];
    assert.ok(win.includes(`aria-label="${s.signIn.title}"`) && win.includes(`<span>${s.signIn.google}</span>`) && win.includes(`<summary>${s.signIn.other}</summary>`) && win.includes(`class="si-x" aria-label="${s.landing.close}"`), lang);
    assert.ok(win.indexOf('value="google"') < win.indexOf("<details") && win.indexOf("<details") < win.indexOf('value="email">') && win.indexOf('value="email">') < win.indexOf("</details>") && !/<details[^>]* open/.test(win), "Google; the rest folded");
    const page = (await b.go("/sign-in?next=/waitlist/thanks&lang=" + lang)).html;
    assert.ok(only(win).length > 1000, lang);
    assert.equal(only(win), only(page), lang + ": one source");
    // One line under the buttons: the terms; nothing about emails (mail-steps.ts)
    assert.ok(/<p class="agree">[^]*?href="\/privacy"[^]*?<\/p><\/form>/.test(win) && !win.includes("mail_no") && !win.includes("mail-line"), lang + ": the terms line only");
    // The field, in each language, then the interview (first-run.ts); no link past it (Jan, 23 Dec 2026)
    assert.ok(!html.includes('class="nobiz"') && html.includes(`<label for="w-url">${s.landing.url}</label>`) && html.includes(`<p class="snote">${s.landing.startNote.replaceAll("'", "&#39;")}</p>`) && html.includes('id="w-url"') && html.includes('name="to" value="interview"'), lang);
    assert.doesNotMatch(html, / on(?:click|submit|input)=|<script[^>]+src=|<link rel="(?:preload|preconnect)"/);
  }
  for (const path of ["/for/hiring", "/for/teams", "/for/smb"]) {
    const html = await (await new Browser().get(path)).text();
    assert.ok(html.includes('<form class="join"') && html.includes('<dialog class="si"') && html.includes(JOIN_SCRIPT) && html.includes('<label for="w-url">Your Instagram, LinkedIn or TikTok (or website)</label>') && !html.includes('name="to"'), path + ": the waiting list, not the interview");
    assert.ok(!html.includes("if:microsoft"), path);
    assert.ok(html.includes("By signing in you accept our") && !html.includes('name="mail_no"'), path + ": the terms line, nothing about emails");
  }
  assert.ok(!(await (await new Browser().get("/pricing")).text()).includes('<dialog class="si"'), "only where the form is");
  // The script: what it fetches, only in the handlers
  assert.deepEqual([...JOIN_SCRIPT.matchAll(/fetch\("([^"]+)"/g)].map((m) => m[1]), ["/api/auth/get-session", "/api/start/pressed", "/waitlist"]);
  new Function(JOIN_SCRIPT);
  // Its rule for an app's browser is the server's
  const app = new RegExp(IN_APP_SOURCE);
  assert.ok(app.test(INSTAGRAM) && !app.test(CHROME));
});

await test("an email address in the website field: which are one", () => {
  for (const s of ["a@b.co", "Rose.Baker+x@mail.example.com", "mailto:a@b.co", "jörg@müller.de"]) assert.ok(EMAIL_TYPED.test(s), s);
  for (const s of ["@rosebakery", "tiktok.com/@rose", "https://tiktok.com/@rose.b", "rosebakery.com", "https://u:p@example.com", "a@b", "a@b.", "youtube.com/@rose.baker", "a b@c.de"]) assert.ok(!EMAIL_TYPED.test(s), s);
});

// ---------- Before sign-in ----------

await test("/start signed out: the sign-in page, back to the step; the questions' old addresses go to /start; nothing asked about a first company", async () => {
  const b = new Browser();
  const before = count("start");
  const one = await b.get("/start");
  assert.equal(one.status, 302);
  assert.equal(new URL(one.headers.get("location")!).search, "?next=%2Fstart");
  assert.equal(count("start"), before + 1, "Get started counted");
  // The questions' old addresses, also an old page's POST: /start
  for (const p of ["/start/new", "/start/grow"]) {
    assert.equal((await b.get(p)).headers.get("location"), "/start");
    assert.equal((await b.post(p, { onboarding: "idea", onboarding_text: "Tea" })).headers.get("location"), "/start");
  }
  assert.equal((await b.get("/start/nothing")).status, 404);
  for (const p of ["/start/ai", "/start/connect/claude", "/start/done"]) assert.equal(new URL((await b.get(p)).headers.get("location")!).search, "?next=" + encodeURIComponent(p));
  // The sign-in step: back to the home page; nothing about an idea
  const step = await b.go("/sign-in?next=/start");
  assert.ok(step.html.includes('<a href="/">Back</a>') && !/idea|surprise/i.test(step.html));
  assert.ok(!b.jar.has("__Host-op_start"), "no cookie of its own");
  for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) assert.equal((await b.post("/start/ai", { ai: "claude" }, h)).status, 403);
});

await test("signed in: straight to which AI; noindex, no-store, a strict CSP; nothing stored about a first company", async () => {
  const b = new Browser();
  const link = await emailLink(b, "ann@example.com");
  assert.ok(link.endsWith("&next=%2Fstart"), link);
  const end = await openLink(b, link);
  assert.equal(end.path, "/start/ai");
  assert.equal(end.res.headers.get("cache-control"), "no-store");
  assert.equal(end.res.headers.get("x-frame-options"), "DENY");
  assert.match(end.res.headers.get("content-security-policy")!, /default-src 'none'.*frame-ancestors 'none'/);
  assert.match(end.html, /noindex/);
  assert.deepEqual(choices(end.html), ["claude", "grok-bot"]);
  assert.ok(end.html.includes(en.ai.grokBot) && !/>Grok<small/.test(end.html), "Grok Bot, not Grok, with its own hint");
  assert.ok(end.html.includes('href="/start/ai?more=1"'));
  assert.ok(!/surprise|your idea|grow my company/i.test(end.html));
  assert.equal(onboardingOf("ann@example.com"), null);
  assert.equal(flowOf("ann@example.com").method, null);
  // The questions' old addresses signed in: on where they are
  for (const p of ["/start/new", "/start/grow", "/start"]) assert.equal((await b.go(p)).path, "/start/ai", p);
});

await test("an answer an old page left in a browser (until 16 December 2026): never read; /start, signing out or another account ends it", async () => {
  const key = "__Host-op_start";
  const old = Buffer.from(JSON.stringify({ method: "idea", text: "The first person's idea", at: new Date().toISOString() })).toString("base64url");
  const b = new Browser();
  b.jar.set(key, old);
  assert.equal((await signIn(b, "first1@example.com")).path, "/start/ai");
  assert.equal(onboardingOf("first1@example.com"), null);
  assert.ok(!b.jar.has(key), "/start ended it");
  const c = new Browser();
  c.jar.set(key, old);
  assert.equal((await openLink(c, await emailLink(c, "first2@example.com", "/account"))).path, "/account");
  await c.post("/sign-out", {});
  assert.ok(!c.jar.has(key), "signing out ended it");
  const d = new Browser();
  await openLink(d, await emailLink(d, "first3@example.com", "/account"));
  d.jar.set(key, old);
  await openLink(d, await emailLink(d, "second3@example.com", "/account"));
  assert.ok(!d.jar.has(key), "another account ended it");
  assert.equal(onboardingOf("second3@example.com"), null);
});

await test("they have a company: /start goes on to connect, or the first message; nothing is made", async () => {
  const made = () => q(`SELECT * FROM company WHERE user_id = ? AND id != 'c1' ORDER BY rowid`, userId("olive@example.com"));
  const b = new Browser();
  await signIn(b, "olive@example.com");
  main.prepare(`DELETE FROM start_flow WHERE user_id = ?`).run(userId("olive@example.com"));
  main.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c1', ?, 'Olive & Oil', 'olive-oil-1a2b', '2026-01-01T00:00:00.000Z')`).run(userId("olive@example.com"));
  for (const p of ["/start", "/start/new", "/start/grow"]) assert.equal((await b.go(p)).path, "/start/ai", p);
  // An old page's answer: nothing made
  await b.post("/start/new", { onboarding: "idea", onboarding_text: "Kayak trips" });
  await b.post("/start/grow", { onboarding: "existing", onboarding_text: "Olive & Oil" });
  assert.equal(made().length, 0);
  // An AI connected: the first message, the same for everyone
  grant("olive@example.com", "Claude");
  const done = await b.go("/start");
  assert.equal(done.path, "/start/done");
  assert.ok(done.html.includes("Use OpenPolsia to start my company.") && done.html.includes("claude.ai/new?q="));
  assert.equal(made().length, 0);
  // In someone else's company only, no AI connected: the dashboard's "Set up
  // routines" leads to the choice, with no question first
  const t = new Browser();
  await signIn(t, "tom@example.com");
  main.prepare(`DELETE FROM start_flow WHERE user_id = ?`).run(userId("tom@example.com"));
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', ?, 'member', '')`).run(userId("tom@example.com"));
  assert.equal((await t.go("/start/ai")).path, "/start/ai");
  assert.equal((await t.followed(await t.post("/start/ai", { ai: "claude" }))).path, "/start/connect/claude");
  main.prepare(`DELETE FROM company_member WHERE company_id = 'c1'`).run();
});

await test("Google: signed up from /start, on to which AI", async () => {
  const b = new Browser();
  const out = await b.post("/sign-in", { via: "google", next: "/start" });
  const to = new URL(out.headers.get("location")!);
  assert.equal(to.host, "accounts.google.com");
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  googleIdToken = `${b64({ alg: "RS256" })}.${b64({ iss: "https://accounts.google.com", aud: "google-client", sub: "g-gus", email: "gus@example.com", email_verified: true, name: "Gus", iat: now, exp: now + 3600, nonce: to.searchParams.get("nonce") ?? undefined })}.sig`;
  const back = await b.get(`/api/auth/callback/google?code=c1&state=${encodeURIComponent(to.searchParams.get("state")!)}`);
  const end = await b.followed(back);
  assert.equal(end.path, "/start/ai");
  assert.equal(onboardingOf("gus@example.com"), null);
});

// ---------- The dashboard's "Turn on daily ideas" (pages/routines-button.ts, mcp/mcp-clients.ts) ----------

const CLAUDE = { client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata", client_name: "Claude", redirect_uris: '["https://claude.ai/api/mcp/auth_callback"]' };
const CODE = { client_id: "https://claude.ai/oauth/claude-code-client-metadata", client_name: "Claude Code", redirect_uris: '["http://localhost/callback","http://127.0.0.1/callback"]' };
const GPT = { client_id: "https://chatgpt.com/oauth/client.json", client_name: "ChatGPT", redirect_uris: '["https://chatgpt.com/connector_platform_oauth_redirect"]' };
const CURSOR = { client_id: "dcr-1", client_name: "Cursor", redirect_uris: '["http://localhost:8787/callback","https://www.cursor.com/agents/mcp/oauth/callback"]' };

await test("which app a connection is: by its own document or callbacks, never by its name", () => {
  assert.deepEqual([CLAUDE, CODE, GPT, CURSOR].map((c) => appOf(c)?.ref), ["claude", "claude-code", "chatgpt", "cursor"]);
  // Registered here, with Claude's own callback only
  assert.equal(appOf({ ...CLAUDE, client_id: "dcr-2" })?.ref, "claude");
  const no = (redirect_uris: string | null, client_name = "Claude", client_id = "dcr-3") => {
    const c = { client_id, client_name, redirect_uris };
    assert.equal(appOf(c), null, String(redirect_uris));
    return nameClient(c);
  };
  // A known name without proof: only where it connects from
  assert.deepEqual(no('["https://evil.example/cb"]'), { ref: null, name: "evil.example", host: "" });
  assert.deepEqual(no('["https://evil.example/cb"]', "My ChatGPT (official)").name, "evil.example");
  assert.deepEqual(no('["http://localhost:4000/cb"]').name, "localhost");
  // One address of its own next to Claude's, or a lookalike, proves nothing
  no('["https://claude.ai/api/mcp/auth_callback","https://evil.example/cb"]');
  no('["https://claude.ai.evil.example/api/mcp/auth_callback"]');
  no('["https://claude.ai/api/mcp/auth_callback/x"]');
  no('["https://www.cursor.com/agents/mcp/oauth/callback","evil://cb"]', "Cursor");
  no('["http://localhost:8787/callback"]', "Cursor");
  no('["https://evil.example/cb"]', "Claude", "https://evil.example/oauth/mcp-oauth-client-metadata");
  no("not json");
  // No client row (a trial, a token made by hand): its own name
  assert.deepEqual(no(null, "Our agent"), { ref: null, name: "Our agent", host: "" });
  assert.deepEqual(no('["https://other.example/cb"]', "Other app"), { ref: null, name: "Other app", host: "other.example" });
});

await test("connected clients: the user's own live ones, the last used first, each once", async () => {
  const b = new Browser();
  await signIn(b, "rita@example.com");
  const put = (c: typeof CLAUDE) => main.prepare(`INSERT OR REPLACE INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES (?, ?, ?, 'dcr', '')`).run(c.client_id, c.client_name, c.redirect_uris);
  const add = (c: typeof CLAUDE, used: string, revoked: string | null = null) => {
    put(c);
    main.prepare(`UPDATE mcp_grant SET client_id = ?, last_used_at = ?, revoked_at = ? WHERE id = ?`).run(c.client_id, used, revoked, grant("rita@example.com", c.client_name));
  };
  assert.deepEqual(await connectedClients(DB, userId("rita@example.com")), []);
  add(CLAUDE, "2026-12-01");
  add(CLAUDE, "2026-12-03");
  add(CURSOR, "2026-12-02");
  add(GPT, "2026-12-09", "2026-12-10");
  assert.deepEqual((await connectedClients(DB, userId("rita@example.com"))).map((c) => c.name), ["Claude", "Cursor"]);
  assert.deepEqual([await connectionApp(DB, q(`SELECT id FROM mcp_grant WHERE client_id = ?`, CURSOR.client_id)[0].id), await connectionApp(DB, "none"), await connectionApp(DB, undefined)], ["Cursor", "unknown", "unknown"]);
});

await test("/dashboard: Turn on daily ideas for the signed-in founder, in their language, on the brand they're on; on a phone Cursor is copied", async () => {
  // What the list of companies reads besides them (overview.ts), empty
  main.exec(`CREATE TABLE company_repo (company_id TEXT, name TEXT, app TEXT); CREATE TABLE company_app (company_id TEXT, name TEXT, live INTEGER)`);
  main.prepare(`INSERT INTO company (id, user_id, name) VALUES ('c9', ?, 'Rita')`).run(userId("rita@example.com"));
  const b = new Browser();
  await signIn(b, "rita@example.com", "/dashboard");
  const page = async (h: Record<string, string> = {}) => (await b.req("/dashboard", { headers: h })).text();
  const en = await page();
  assert.ok(en.includes('<details class="rt">') && en.includes("<span>Claude</span>") && en.includes("https://cursor.com/link/prompt?text="), en.slice(en.indexOf('class="head"'), en.indexOf('class="head"') + 900));
  assert.ok((await page({ "accept-language": "nl" })).includes(encodeURIComponent("Zet mijn dagelijkse ideeën van OpenPolsia aan.")));
  // (cursor.com/grok-bot/… is Grok Bot's own link, in the delete menu)
  assert.ok(!(await page({ "user-agent": IPHONE })).includes("cursor.com/link/prompt"));
  main.prepare(`UPDATE mcp_grant SET revoked_at = 'x' WHERE user_id = ?`).run(userId("rita@example.com"));
  assert.ok((await page()).includes('href="/start/ai">Turn on daily ideas</a>'));
  main.prepare(`DELETE FROM company WHERE id = 'c9'`).run();
});

await test("Turn on daily ideas: one app opens with the message in it, several a menu, none the choice of an AI; both brands, every language. On: what the last run sent, its ideas, change or stop", () => {
  const brand = (o: string) => brandOfHost(new URL(o).hostname);
  const html = (list: (typeof CLAUDE)[], o: { lang?: Lang; phone?: boolean; on?: string } = {}) =>
    routinesButton({ clients: list.map(nameClient), lang: o.lang ?? "en", phone: o.phone ?? false }, brand(o.on ?? FIRMKIT));
  const many = "Turn on my daily ideas from Firmkit.";
  assert.equal(turnOnMessage(brand(FIRMKIT), "en"), many);
  assert.equal(turnOnMessage(brand(ORIGIN), "en"), "Turn on my daily ideas from OpenPolsia.");
  for (const lang of LANG_CODES) {
    const one = turnOnMessage(brand(FIRMKIT), lang);
    assert.ok(one.includes("Firmkit") && !/[{}]|OpenPolsia/.test(one), lang);
  }
  assert.equal(html([]), '<a class="cta sec" href="/start/ai">Turn on daily ideas</a>');
  const href = (h: string) => h.match(/href="([^"]*)"/)?.[1].replace(/&amp;/g, "&");
  const param = (h: string, k: string) => new URL(href(h)!).searchParams.get(k);
  const claude = html([CLAUDE]);
  assert.ok(claude.startsWith('<a class="cta sec" href="https://claude.ai/new?q=') && claude.includes('>Turn on daily ideas<span class="in"> in Claude</span></a>') && !claude.includes("data-copy"));
  assert.equal(param(claude, "q"), many);
  assert.equal(param(html([CURSOR]), "text"), many);
  // ChatGPT: never ?q=, which sends at once; copied too
  const gpt = html([GPT]);
  assert.equal(param(gpt, "prompt"), many);
  assert.ok(!gpt.includes("q=") && gpt.includes(`data-copy="${many}"`));
  assert.ok(html([CODE]).includes('href="claude-cli://open?q=') && html([CODE]).includes("data-copy"));
  // The next step opens a chat app before a coding tool used later; only coding tools: the last one
  const pickRef = (list: (typeof CLAUDE)[]) => stepClient(list.map(nameClient))?.ref;
  assert.equal(pickRef([CODE, CLAUDE]), "claude");
  assert.equal(pickRef([CURSOR, CODE, GPT]), "chatgpt");
  assert.equal(pickRef([CODE, CURSOR]), "claude-code");
  assert.equal(pickRef([]), undefined);
  // On a phone there is no terminal and no Cursor: copied, nothing opened
  for (const c of [CODE, CURSOR]) assert.ok(html([c], { phone: true }).startsWith("<button") && !html([c], { phone: true }).includes("href"));
  // An unproven client: its name as text, no link of any kind
  const evil = { client_id: "x", client_name: `Bot"><img src=x onerror=alert(1)>`, redirect_uris: '["https://evil.example/cb"]' };
  const fake = { client_id: "y", client_name: "Claude", redirect_uris: '["https://fake.example/cb"]' };
  assert.ok(!/href|<img/.test(html([evil])) && !html([fake]).includes("claude.ai"));
  const menu = html([CLAUDE, evil, fake], { on: ORIGIN });
  assert.ok(menu.startsWith('<details class="rt">') && menu.includes("<span>Claude</span></a>") && menu.includes("<small>evil.example</small>") && menu.includes("<span>fake.example</span>") && !menu.includes("<img"));
  assert.equal((menu.match(/Claude/g) ?? []).length, 1);
  assert.ok(menu.includes("OpenPolsia") && !menu.includes("Firmkit"));
  // On: one line with what the last run did. Right after the first one: when they start
  const at = Date.parse("2026-12-13T12:00:00Z");
  type Last = Parameters<typeof routinesButton>[0]["last"];
  const on = (state: "never" | "tried" | "on" | "stopped", lastRun: string | null, nextFrom: string | null = null, fresh = !!lastRun && at - Date.parse(lastRun) < 48 * 3600_000, last: Last = null, clients = [CLAUDE], o: { phone?: boolean; lang?: Lang } = {}) =>
    routinesButton({ clients: clients.map(nameClient), ideas: { state, lastRun, nextFrom, fresh }, last, timeZone: "Europe/Amsterdam", lang: o.lang ?? "en", phone: o.phone ?? false }, brand(FIRMKIT), at);
  assert.equal(on("tried", "2026-12-13T08:00:00Z"), '<span class="ideas-on">Daily ideas start tomorrow</span>');
  assert.ok(on("tried", "2026-12-13T11:30:00Z", "2026-12-14T07:30:00Z").includes("Daily ideas start in 2 days"));
  // Off in every way (never, tried long ago, stopped, on but not known, not known at all): the button
  const noStatus = routinesButton({ clients: [CLAUDE].map(nameClient), ideas: null, lang: "en", phone: false }, brand(FIRMKIT), at);
  for (const h of [on("never", null), on("tried", "2026-12-01T08:00:00Z"), on("stopped", "2026-12-13T08:00:00Z"), on("stopped", null), on("on", null), noStatus]) assert.ok(h.includes(">Turn on daily ideas") && h.includes("claude.ai") && !h.includes("ideas-on"), h);
  const idea = (title: string, o: { app?: string | null; lang?: string; company?: string; code?: string } = {}) => ({ title, code: o.code ?? "K7F2", app: o.app === undefined ? "claude" : o.app, lang: o.lang ?? "en", company: o.company ?? "Acme" });
  const today: Last = { at: "2026-12-13T08:05:00Z", ideas: [idea("Fix the <b>form</b>", { company: "Acme & Co" }), idea("Call Ann", { code: "Q2W3" }), idea("Raise the price", { code: "ZX12", lang: "nl" })] };
  const sent = on("on", "2026-12-13T08:00:00Z", null, true, today);
  assert.ok(sent.startsWith('<div class="ideas-on">Daily ideas: <details class="rt"><summary>3 ideas emailed today<svg'), sent);
  // Each idea opens the AI it was written in, with the email button's own message, in its language; titles escaped
  const items = [...sent.matchAll(/<a class="it" href="([^"]*)"[^>]*><span>([^<]*)<\/span><small>([^<]*)<\/small><\/a>/g)];
  assert.deepEqual(items.map((m) => [new URL(m[1].replaceAll("&amp;", "&")).searchParams.get("q"), m[2], m[3]]), [
    ["Let's do this idea from Firmkit: Fix the <b>form</b> (K7F2)", "Fix the &lt;b&gt;form&lt;/b&gt;", "Acme &amp; Co"],
    ["Let's do this idea from Firmkit: Call Ann (Q2W3)", "Call Ann", "Acme"],
    [fill(LANGS.nl.ideas.message, { brand: "Firmkit", title: "Raise the price", code: "ZX12" }), "Raise the price", "Acme"]
  ]);
  assert.ok(!sent.includes("<b>form"));
  // change or stop: their AI, with the message in the founder's language, not sent
  const change = /<a class="chg" href="([^"]*)"[^>]*>change or stop<\/a><\/div>$/.exec(sent);
  assert.equal(new URL(change![1].replaceAll("&amp;", "&")).searchParams.get("q"), "I want to change or stop my daily ideas from Firmkit.");
  assert.equal(new URL(/class="chg" href="([^"]*)"/.exec(on("on", "2026-12-13T08:00:00Z", null, true, today, [CLAUDE], { lang: "nl" }))![1].replaceAll("&amp;", "&")).searchParams.get("q"), "Ik wil mijn dagelijkse ideeën van Firmkit wijzigen of stoppen.");
  for (const lang of LANG_CODES) assert.ok(!/[{}]/.test(fill(LANGS[lang].ideas.changeMessage, { brand: "Firmkit" })) && LANGS[lang].ideas.changeMessage.includes("{brand}"), lang);
  // One idea; yesterday's run
  assert.ok(on("on", "2026-12-12T08:00:00Z", null, true, { at: "2026-12-12T08:01:00Z", ideas: [idea("One")] }).includes("<summary>1 idea emailed yesterday<svg"));
  // A run that sent nothing: said so; the menu has the last ones, with their day
  const none = on("on", "2026-12-13T08:00:00Z", null, true, { at: "2026-12-11T08:01:00Z", ideas: [idea("Older")] });
  assert.ok(none.includes("<summary>nothing new today<svg") && none.includes('<div class="menu"><small class="hd">Emailed 11 Dec</small>') && none.includes("<span>Older</span>"), none);
  const nothing = on("on", "2026-12-13T08:00:00Z");
  assert.ok(nothing.startsWith('<div class="ideas-on">Daily ideas: <span>nothing new today</span><a class="chg" href="https://claude.ai/new?q=') && !nothing.includes("<details"), nothing);
  // Written in an AI we can't open, or in Claude Code on a phone: copied; change or stop in the one used last
  const copied = on("on", "2026-12-13T08:00:00Z", null, true, { at: "2026-12-13T08:01:00Z", ideas: [idea("Odd", { app: null }), idea("Term", { app: "claude-code" })] }, [GPT, CLAUDE], { phone: true });
  assert.ok(copied.includes(`<button type="button" class="it" data-copy="Let's do this idea from Firmkit: Odd (K7F2)" data-ai="your AI"><span>Odd</span>`), copied);
  assert.ok(copied.includes(`<button type="button" class="it" data-copy="Let's do this idea from Firmkit: Term (K7F2)" data-ai="Claude Code"><span>Term</span>`), copied);
  assert.ok(/<a class="chg" href="https:\/\/chatgpt\.com\/\?prompt=[^"]*" target="_blank" rel="noopener" data-copy="I want to change or stop my daily ideas from Firmkit\." data-ai="ChatGPT">change or stop<\/a>/.test(copied), copied);
  // No AI connected any more: copied for whichever they use
  assert.ok(on("on", "2026-12-13T08:00:00Z", null, true, null, []).includes('<button type="button" class="chg" data-copy="I want to change or stop my daily ideas from Firmkit." data-ai="your AI">change or stop</button>'));
  // One link, for an email: only where it is sure to fill the message in
  assert.equal(param(`href="${turnOnUrl(brand(FIRMKIT), "en", "claude")}"`, "q"), many);
  for (const app of ["chatgpt", "claude-code", "cursor", "x", null]) assert.equal(turnOnUrl(brand(FIRMKIT), "en", app), "https://firmkit.ai/dashboard");
});

// ---------- Which AI, its steps, connected ----------

await test("install steps: each AI's own link or command with this flow's address; unknown ones back to the choice", async () => {
  const b = new Browser();
  await signIn(b, "kit@example.com");
  const pick = async (ai: string) => b.followed(await b.post("/start/ai", { ai }));
  const claude = await pick("claude");
  assert.equal(claude.path, "/start/connect/claude");
  assert.ok(claude.html.includes("https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Open%20Polsia&amp;connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dstart"));
  const gpt = await pick("chatgpt");
  assert.ok(gpt.html.includes('href="https://chatgpt.com/plugins"') && gpt.html.includes("Business, Enterprise or Edu") && gpt.html.includes("https://openpolsia.com/mcp?ref=start"));
  const cc = await pick("claude-code");
  assert.ok(cc.html.includes("claude mcp add --transport http --scope user OpenPolsia &quot;https://openpolsia.com/mcp?ref=start&quot;\nclaude mcp login OpenPolsia"));
  const cursor = await pick("cursor");
  const link = new URL(cursor.html.match(/href="(cursor:[^"]+)"/)![1].replaceAll("&amp;", "&"));
  assert.deepEqual(JSON.parse(atob(link.searchParams.get("config")!)), { url: "https://openpolsia.com/mcp?ref=start" });
  assert.equal((await pick("nope")).path, "/start/ai");
  assert.equal((await b.go("/start/connect/nope")).path, "/start/ai");
  const more = await (await b.get("/start/ai?more=1")).text();
  const rest = [...more.matchAll(/name="ai" value="([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(rest.length > 10 && !rest.includes("claude"));
  assert.equal(rest[0], "chatgpt");
  assert.equal(rest.length, CLIENTS.length - 3, "all but the two and Instinct");
  assert.deepEqual([choices(more, true), more.includes(en.ai.notOnPhone), more.includes("openpolsia.com/start")], [[], false, false]);
  const steps = async (ai: string) => (await pick(ai)).html.replaceAll("&amp;", "&");
  assert.ok((await steps("poke")).includes('href="https://poke.com/integrations/new?name=OpenPolsia&url=https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dstart"'));
  assert.ok((await steps("pally")).includes("<code>Connect the MCP server https://openpolsia.com/mcp?ref=start</code>"));
  const grok = await steps("grok");
  assert.ok(grok.includes('href="https://grok.com/connectors"') && grok.includes("<strong>New Connector</strong>") && !grok.includes("Grok app:"));
  assert.ok((await steps("grok-bot")).includes('href="grokbot://app/v1/prompt?text=Add%20this%20MCP%20server%3A%20https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dstart" data-install'));
  for (const ai of rest) {
    const p = await pick(ai);
    assert.equal(p.path, `/start/connect/${ai}`);
    // (Gemini CLI installs an extension, which holds the address itself)
    if (ai !== "gemini") assert.match(p.html, /ref(=|%3D)start/, ai);
    const other = p.html.match(/.{60}ref(=|%3D)(?!start)[a-z].{20}/)?.[0];
    assert.equal(other, undefined, ai);
  }
  // Firmkit: its own address, also inside Cursor's encoded link
  const f = new Browser(CHROME, FIRMKIT);
  await signIn(f, "fay@example.com");
  for (const ai of ["claude", "grok", "poke", "pally", ...rest]) {
    const p = await f.followed(await f.post("/start/ai", { ai }));
    assert.doesNotMatch(p.html, /open ?polsia/i, ai);
    const config = p.html.match(/config=([^"&]+)/)?.[1];
    if (config) assert.ok(atob(decodeURIComponent(config)).includes("https://firmkit.ai/mcp?ref=start"), ai);
    if (["cursor", "lm-studio", "vscode"].includes(ai)) assert.ok(config || p.html.includes("firmkit.ai"), ai);
  }
});

await test("on a phone: Claude works there, ChatGPT and the desktop apps say to open it on a computer", async () => {
  const b = new Browser(IPHONE);
  const picker = await signIn(b, "phil@example.com");
  assert.deepEqual(choices(picker.html), ["claude", "grok-bot"]);
  const claude = await b.followed(await b.post("/start/ai", { ai: "claude" }));
  assert.ok(claude.html.includes("claude.ai/customize/connectors") && claude.html.includes(en.connect.claudePhone) && !claude.html.includes("not the Claude app"));
  const gpt = await b.followed(await b.post("/start/ai", { ai: "chatgpt" }));
  assert.ok(gpt.html.includes("<code>openpolsia.com/start</code>") && !gpt.html.includes("chatgpt.com/plugins"));
  // Greyed out, and still answered when it is opened directly
  const more = (await b.go("/start/ai?more=1")).html;
  assert.deepEqual(choices(more).sort(), ["gemini-app", "grok", "claude-cowork", "raycast", "poke", "pally"].sort());
  const off = choices(more, true);
  assert.equal(off[0], "chatgpt");
  assert.deepEqual([off.length, more.split(en.ai.notOnPhone).length - 1], [CLIENTS.length - 9, CLIENTS.length - 9]);
  assert.ok(more.includes("On a computer? Open <strong>openpolsia.com/start</strong> there."));
  for (const ai of off) assert.ok((await b.go("/start/connect/" + ai)).html.includes("<code>openpolsia.com/start</code>"), ai);
  // Nothing shows that Instinct can add us: not in a list, no steps
  assert.equal((await b.go("/start/connect/instinct")).path, "/start/ai");
  assert.equal((await b.followed(await b.post("/start/ai", { ai: "instinct" }))).path, "/start/ai");
});

const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";

await test("Android: no Raycast; Claude's plain link, and the same one to copy; an iPhone and a computer get the ending that keeps the form in the browser", async () => {
  const b = new Browser(ANDROID);
  await signIn(b, "andy@example.com");
  const more = (await b.go("/start/ai?more=1")).html;
  assert.ok(!choices(more).includes("raycast") && choices(more, true).includes("raycast"));
  const add = "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Open%20Polsia&connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dstart";
  const html = (await b.go("/start/connect/claude")).html.replaceAll("&amp;", "&");
  assert.ok(html.includes(`href="${add}"`) && html.includes(`<code>${add}</code>`) && html.includes(en.connect.claudeLink));
  for (const ua of [IPHONE, CHROME]) {
    const other = new Browser(ua);
    other.jar = new Map(b.jar);
    const page = (await other.go("/start/connect/claude")).html.replaceAll("&amp;", "&");
    assert.ok(page.includes(`href="${add}#no_universal_links"`) && !page.includes(en.connect.claudeLink), ua);
    assert.equal(page.includes(en.connect.claudeAgain), ua === IPHONE);
  }
});

await test("Gemini: second in the US only; inside another app's browser: this page's address to open in a real one", async () => {
  const b = new Browser(IPHONE);
  await signIn(b, "una@example.com");
  const at = async (path: string, country: string, ua = IPHONE) => {
    const request = new Request(ORIGIN + path, { headers: { "user-agent": ua, cookie: [...b.jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    Object.defineProperty(request, "cf", { value: { country } });
    return (await worker.fetch(request as any, env, ctx)).text();
  };
  assert.deepEqual(choices(await at("/start/ai", "US")), ["claude", "gemini-app", "grok-bot"]);
  assert.deepEqual(choices(await at("/start/ai", "NL")), ["claude", "grok-bot"]);
  assert.ok(!(await at("/start/ai?more=1", "US")).includes('value="gemini-app"'));
  assert.ok((await at("/start/ai?more=1", "NL")).includes(`<small>${en.ai.us}</small>`));
  const inside = [
    ["Instagram 300.0.0.0", "Safari", IPHONE],
    ["[FBAN/FBIOS;FBAV/500.0.0.0]", "Safari", IPHONE],
    ["[LinkedInApp]/9.30", "Safari", IPHONE],
    ["Twitter for iPhone/11.0", "Safari", IPHONE],
    ["Instagram 300.0.0.0 Android", "Chrome", ANDROID]
  ];
  for (const [app, browser, ua] of inside) {
    const html = await at("/start/connect/claude", "NL", `${ua} ${app}`);
    assert.ok(html.includes(`Open this page in ${browser}:`) && html.includes("<code>https://openpolsia.com/start/connect/claude</code>"), app);
  }
  for (const ua of [IPHONE, ANDROID, CHROME]) assert.ok(!(await at("/start/connect/claude", "NL", ua)).includes("another app"), ua);
  for (const ai of ["pally", "chatgpt"]) assert.ok(!(await at("/start/connect/" + ai, "NL", `${IPHONE} Instagram 300.0.0.0`)).includes("another app"), ai);
});

await test("every AI's steps in every language, on each device: all filled in, nothing of English's keys left; a logo of its own", () => {
  for (const lang of LANG_CODES)
    for (const phone of [false, true])
      for (const guide of CLIENTS) {
        const v = { brand: brandOfHost("firmkit.ai"), lang, nonce: "n", phone, android: phone, inApp: true, us: true, agree: "", path: "/start/connect/" + guide.ref };
        const html = connectPageHTML(v, { guide });
        assert.doesNotMatch(html, /\{(brand|ai|url|browser)\}|undefined/, `${lang} ${guide.ref}`);
        assert.doesNotMatch(html, /open ?polsia/i, guide.ref);
      }
  const v = { brand: brandOfHost("firmkit.ai"), lang: "en" as const, nonce: "n", phone: false, agree: "", path: "/start/ai" };
  const both = aiPageHTML(v, {}) + aiPageHTML(v, { more: true });
  assert.equal((both.match(/class="tile"><(svg|img) class="logo"/g) || []).length, CLIENTS.length - 1);
  assert.ok(!both.includes('class="mono"'));
});

await test("connected: only your own connection counts, by that AI or made after the choice; revoked doesn't; then the first message", async () => {
  const b = new Browser();
  const status = async (ai: string, who = b) => (await who.get("/api/start/status?ai=" + ai)).json() as Promise<{ connected: boolean }>;
  assert.equal((await new Browser().get("/api/start/status?ai=claude")).status, 401);
  assert.equal((await new Browser().post("/api/start/install", {})).status, 401);
  await signIn(b, "may@example.com");
  await b.post("/start/ai", { ai: "claude" });
  assert.deepEqual(await status("claude"), { connected: false });
  grant("ann@example.com", "Claude");
  assert.deepEqual(await status("claude"), { connected: false }, "another user's");
  const g = grant("may@example.com", "Claude");
  assert.deepEqual(await status("claude"), { connected: true });
  const done = await b.go("/start");
  assert.equal(done.path, "/start/done");
  assert.ok(done.html.includes("Use OpenPolsia to start my company.") && done.html.includes("https://claude.ai/new?q=Use%20OpenPolsia%20to%20start%20my%20company."));
  // Another AI: waits for its own connection
  await b.post("/start/ai", { ai: "cursor" });
  assert.deepEqual(await status("cursor"), { connected: false }, "an older connection by another AI");
  assert.equal((await b.go("/start")).path, "/start/connect/cursor");
  await new Promise((r) => setTimeout(r, 5));
  grant("may@example.com", "Some other name");
  assert.deepEqual(await status("cursor"), { connected: true }, "made since, whatever it calls itself");
  main.prepare(`UPDATE mcp_grant SET revoked_at = 'x' WHERE user_id = ?`).run(userId("may@example.com"));
  assert.equal((await b.go("/start")).path, "/start/connect/cursor", "revoked");
  assert.ok(g);
});

await test("stopped halfway: /start goes on at the step, on another device too; with a company until an AI is connected", async () => {
  const a = new Browser();
  await signIn(a, "sam@example.com");
  const other = new Browser();
  const link = await emailLink(other, "sam@example.com");
  assert.equal((await openLink(other, link)).path, "/start/ai");
  await a.post("/start/ai", { ai: "chatgpt" });
  assert.equal((await other.go("/start")).path, "/start/connect/chatgpt");
  for (const [p, to] of [["/start/connect/chatgpt", "/start/connect/chatgpt"], ["/start/ai", "/start/ai"], ["/start", "/start/connect/chatgpt"]]) assert.equal(linkNext(p, ORIGIN), p, to);
  assert.equal(linkNext("/start/connect/../../oauth", ORIGIN), "/dashboard");
  main.prepare(`INSERT INTO company (id, user_id, name) VALUES ('c2', ?, 'Draft')`).run(userId("sam@example.com"));
  assert.equal((await other.go("/start")).path, "/start/connect/chatgpt", "a company, no AI yet");
  assert.equal((await other.go("/start/new")).path, "/start/connect/chatgpt", "the questions' old address: on at the step");
  grant("sam@example.com", "ChatGPT");
  assert.equal((await other.go("/start")).path, "/start/done", "done here: the first message");
  assert.equal((await other.go("/start/connect/chatgpt")).path, "/start/done");
  assert.ok((await other.go("/start/done")).html.includes("Use OpenPolsia to start my company."));
});

await test("connected with something built already: /start/done and /dashboard turn daily ideas on, until they are on or stopped", async () => {
  for (const m of ["0126_daily_ideas", "0128_daily_ideas_on"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const b = new Browser();
  await signIn(b, "vic@example.com", "/dashboard");
  const id = userId("vic@example.com");
  main.prepare(`INSERT INTO company (id, user_id, name) VALUES ('v1', ?, 'Vic')`).run(id);
  main.prepare(`INSERT OR REPLACE INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES (?, 'Claude', ?, 'dcr', '')`).run(CLAUDE.client_id, CLAUDE.redirect_uris);
  main.prepare(`UPDATE mcp_grant SET client_id = ? WHERE id = ?`).run(CLAUDE.client_id, grant("vic@example.com", "Claude"));
  const done = async () => (await b.go("/start/done")).html.match(/href="([^"]*)"[^>]*>Turn on daily ideas</)?.[1];
  const dashboard = async () => (await b.go("/dashboard")).html;
  assert.equal(await done(), undefined, "nothing built");
  main.exec(`INSERT INTO company_app (company_id, name, live) VALUES ('v1', 'site', -1)`);
  assert.equal(await done(), undefined, "no website yet");
  main.exec(`UPDATE company_app SET live = 0 WHERE company_id = 'v1'`);
  assert.equal(new URL((await done())!).searchParams.get("q"), "Turn on my daily ideas from OpenPolsia.");
  assert.ok((await dashboard()).includes('Turn on daily ideas<span class="in"> in Claude'));
  const now = Date.now();
  for (const at of [now - 86400_000, now]) main.prepare(`INSERT INTO ideas_run (user_id, day, asked, at, grant_id) VALUES (?, ?, 0, ?, 'g')`).run(id, new Date(at).toISOString().slice(0, 10), new Date(at).toISOString());
  assert.equal(await done(), undefined, "on");
  const nothing = await dashboard();
  assert.ok(nothing.includes("Daily ideas: <span>nothing new today</span>") && !nothing.includes("Turn on daily ideas"));
  // Today's run emailed: the line says so and opens its ideas
  const iso = new Date(now).toISOString();
  main.prepare(`INSERT INTO ideas_email (id, user_id, at, subject, grant_id) VALUES ('e1', ?, ?, 's', 'g')`).run(id, iso);
  main.prepare(`INSERT INTO idea (id, user_id, company_id, email_id, code, token_hash, app, lang, kind, title, pitch, prompt, sent_at) VALUES ('i1', ?, 'v1', 'e1', 'K7F2', 'h', 'claude', 'en', 'fix', 'Fix the form', 'p', 'p', ?)`).run(id, iso);
  const emailed = await dashboard();
  assert.ok(emailed.includes("<summary>1 idea emailed today<svg") && emailed.includes("<span>Fix the form</span><small>Vic</small>") && emailed.includes(">change or stop</a>"), emailed.slice(emailed.indexOf('class="head"'), emailed.indexOf('class="head"') + 1500));
  main.prepare(`INSERT INTO ideas_state (user_id, stopped_at) VALUES (?, 'x')`).run(id);
  assert.equal(await done(), undefined, "stopped");
  assert.ok((await dashboard()).includes("Turn on daily ideas"));
  main.exec(`DELETE FROM company WHERE id = 'v1'; DELETE FROM company_app; DELETE FROM idea; DELETE FROM ideas_email`);
});

// ---------- Languages ----------

await test("which language: the saved choice, the browser's, English", () => {
  const asks: [string, Lang | null][] = [["nl-NL,nl;q=0.9,en;q=0.8", "nl"], ["pt-PT", "pt-br"], ["pt-BR,en;q=0.5", "pt-br"], ["ja,de;q=0.5,fr;q=0.7", "fr"], ["en-GB,nl;q=0.9", "en"], ["ja", null], ["*", null], ["nl;q=0", null], ["constructor", null], ["", null]];
  for (const [header, want] of asks) assert.equal(browserLang(header), want, header);
  assert.equal(browserLang(null), null);
});

await test("landing: an address per language with canonical and hreflang; the root follows people, stays English for crawlers, never redirects", async () => {
  for (const lang of LANG_CODES) {
    const res = await new Browser().get(landingPath(lang));
    const html = await res.text();
    assert.equal(res.status, 200, lang);
    assert.ok(html.includes(`<html lang="${langTag(lang)}">`) && html.includes(`<link rel="canonical" href="${ORIGIN}${landingPath(lang)}" />`), lang);
    for (const l of LANG_CODES) assert.ok(html.includes(`hreflang="${langTag(l)}" href="${ORIGIN}${landingPath(l)}" />`), `${lang} > ${l}`);
    assert.ok(html.includes(`hreflang="x-default" href="${ORIGIN}/" />`));
    assert.equal((html.match(/class="cta[ "]/g) || []).length, 2);
    // The line names the two AIs (chips), the description says what it does
    const { sub, description, start } = LANGS[lang].landing;
    assert.ok(sub.includes("{grokBot}") && sub.includes("{claude}"), lang);
    assert.equal(html.split(description).length - 1, 2, lang);
    assert.ok(html.includes(`<a class="cta start" href="#w-url">${start}<svg`), lang);
    assert.doesNotMatch(html, /\{\{|\{brand\}/);
    assert.match(res.headers.get("cache-control")!, /private/);
    assert.match(res.headers.get("vary")!, /Accept-Language.*Cookie/);
  }
  const nl = await new Browser(CHROME, FIRMKIT, "nl-NL,nl;q=0.9").get("/");
  assert.equal(nl.status, 200);
  const html = await nl.text();
  assert.ok(html.includes(`>${LANGS.nl.landing.start}<svg`) && html.includes('canonical" href="https://openpolsia.com/nl"'));
  for (const l of LANG_CODES) assert.ok(html.includes(`hreflang="${langTag(l)}" href="${ORIGIN}${landingPath(l)}" />`), `firmkit.ai > ${l}`);
  assert.doesNotMatch(withoutSeoTags(html).replaceAll("github.com/janwilmake/openpolsia", ""), /open ?polsia/i);
  const bot = await new Browser("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", ORIGIN, "nl").get("/");
  assert.equal(bot.status, 200);
  assert.ok((await bot.text()).includes('<html lang="en">'));
  assert.equal((await new Browser().get("/xx")).status, 404);
});

await test("the menu: the choice saved, the same page again; a Dutch browser can have English; nothing else accepted", async () => {
  const b = new Browser(CHROME, ORIGIN, "nl");
  assert.ok((await b.go("/")).html.includes('href="/?lang=en"'));
  assert.ok((await b.go("/?lang=en")).html.includes('<html lang="en">'));
  assert.equal(b.jar.get("op_lang"), "en");
  assert.ok((await b.go("/start")).html.includes(en.signIn.google));
  // A language's own page is a choice too
  await b.get("/pt-br");
  assert.ok((await b.go("/start")).html.includes(LANGS["pt-br"].signIn.google));
  const res = await b.get("/start/ai?more=1&lang=de");
  assert.equal(res.headers.get("location"), "/start/ai?more=1");
  assert.equal(b.jar.get("op_lang"), "de");
  assert.match(res.headers.getSetCookie()[0], /^op_lang=de; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure$/);
  const bad = await b.get("/start?lang=%22%3Ex");
  assert.equal(bad.headers.get("location"), "/start");
  assert.equal(bad.headers.getSetCookie().length, 0);
  assert.equal(b.jar.get("op_lang"), "de");
  const page = await b.go("/sign-in?next=/start&lang=fr");
  assert.equal(page.path, "/sign-in?next=%2Fstart");
  assert.ok(page.html.includes(LANGS.fr.signIn.google));
});

await test("in Dutch, start to end: every page, sign-in and its email; kept for another device; the consent page stays English", async () => {
  const b = new Browser(CHROME, ORIGIN, "nl");
  const nl = LANGS.nl;
  const shown = (html: string, ...texts: string[]) => {
    const plain = html.replaceAll("&#39;", "'").replaceAll("&amp;", "&");
    assert.ok(html.includes('<html lang="nl">'));
    for (const t of texts) assert.ok(plain.includes(t), t);
  };
  const page = await b.go("/start");
  shown(page.html, nl.signIn.google, nl.signIn.send, nl.signIn.or, nl.build.terms);
  assert.ok(page.html.includes('<p class="agree">Door in te loggen accepteer je onze <a href="/terms"'));
  shown(await (await b.post("/sign-in", { via: "email", email: "nope", next: "/start" })).text(), nl.signIn.badEmail);
  const link = await emailLink(b, "bakker@example.com");
  const mail = mails.at(-1)!;
  assert.equal(mail.subject, "Inloggen bij OpenPolsia");
  assert.ok(mail.text.includes("Log in als bakker@example.com:") && mail.text.includes(nl.mail.ignore) && !/\{\w+\}/.test(mail.text));
  shown((await b.go(new URL(link).pathname + new URL(link).search)).html, nl.signIn.confirmTitle, "Als bakker@example.com.");
  const ai = await openLink(b, link);
  shown(ai.html, nl.ai.title, nl.ai.grokBot);
  for (const ref of ["claude", "chatgpt", "claude-code", "cursor", "grok", "grok-bot", "poke", "pally", "gemini-app", "zed"]) shown((await b.followed(await b.post("/start/ai", { ai: ref }))).html, nl.connect.waiting, ref === "zed" ? nl.connect.english : nl.connect.another);
  assert.equal(flowOf("bakker@example.com").lang, "nl");
  // Another device with an English browser: the language they had here
  const other = new Browser(IPHONE, ORIGIN, "en-US");
  shown((await signIn(other, "bakker@example.com")).html, nl.connect.waiting);
  // ... until they choose another one
  assert.ok((await other.go("/start?lang=en")).html.includes(en.connect.waiting));
  assert.equal(flowOf("bakker@example.com").lang, "en");
  grant("bakker@example.com", "Zed");
  assert.ok((await b.go("/start")).html.includes("Zed is connected"), "their last choice goes with them");
  shown((await b.go("/start?lang=nl")).html, "Zed is verbonden", "Gebruik OpenPolsia om mijn bedrijf te starten.");
  const consent = await b.get("/oauth/authorize");
  assert.ok(!(await consent.text()).includes('lang="nl"'));
});

// ---------- Pages, strings, numbers ----------

await test("Always allow: on the success page for the Claude app and Cowork only, before the first message, in every language, with the browser line on a phone", () => {
  const v = { brand: brandOfHost("firmkit.ai"), lang: "en" as const, nonce: "n", phone: false, path: "/start/done" };
  const page = (ref: string, over = {}) => donePageHTML({ ...v, ...over }, { guide: CLIENTS.find((c) => c.ref === ref)!, name: "x", message: null });
  for (const ref of ["claude", "claude-cowork"]) {
    const html = page(ref);
    assert.ok(html.includes('href="https://claude.ai/customize/connectors/yours"') && html.includes("Open Firmkit there.") && html.includes("<strong>Always allow</strong>"), ref);
    assert.ok(html.indexOf('class="allow"') < html.indexOf(en.done.paste.split("{")[0]), "first");
  }
  for (const ref of ["claude-code", "chatgpt", "cursor"]) assert.ok(!page(ref).includes("Always allow"), ref);
  const line = "browser, not the Claude app.";
  assert.ok(!page("claude").includes(line) && page("claude", { phone: true }).includes(line));
  for (const lang of LANG_CODES) {
    const html = page("claude", { lang });
    assert.ok(html.includes("<strong>Tool permissions</strong>") && html.includes("<strong>Always allow</strong>") && !/\{brand\}/.test(html), lang);
  }
});

await test("the first week's plan: next to the draft or alone, at most five steps, escaped, each with its message; the sign-in page's line", () => {
  const v = { brand: brandOfHost("firmkit.ai"), lang: "en" as const, nonce: "n", phone: false, path: "/start/done" };
  const o = { guide: null, name: "Claude", message: null };
  const plan = { title: "Your first week", steps: Array.from({ length: 7 }, (_, i) => ({ title: `<b>Step ${i}</b>`, message: `Do "${i}"` })) };
  const none = donePageHTML(v, o);
  assert.ok(!none.includes('class="plan"') && !none.includes('class="pair"'));
  const alone = donePageHTML(v, { ...o, plan });
  assert.equal((alone.match(/<li>/g) || []).length, 5);
  assert.ok(alone.includes("&lt;b&gt;Step 0&lt;/b&gt;") && alone.includes("Do &quot;4&quot;") && !alone.includes("<b>Step"));
  assert.equal((alone.match(/data-copy>/g) || []).length, 6);
  assert.ok(donePageHTML(v, { ...o, plan, draft: "<i>draft</i>" }).includes('<div class="pair"><div><i>draft</i></div><section class="plan">'));
  const at = { brand: brandOfHost("firmkit.ai"), lang: "en" as const, path: "/sign-in?next=%2Fstart" };
  const page = { action: "/sign-in", next: "/start", microsoft: false };
  assert.ok(signInStepHTML(at, { ...page, note: "We email you." }).includes('<p class="agree">We email you.</p>') && !signInStepHTML(at, page).includes("undefined"));
  // Both are optional for the hooks
  const hooks: StartDraftHooks | null = START_DRAFT;
  assert.ok(hooks === null || typeof hooks.panel === "function");
});

await test("the pages' scripts parse and carry the page's nonce; no inline handlers", async () => {
  const b = new Browser();
  await signIn(b, "sid@example.com");
  const r = await b.followed(await b.post("/start/ai", { ai: "claude" }));
  const nonce = r.res.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1];
  const scripts = [...r.html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0][1], ` nonce="${nonce}"`);
  new Function(scripts[0][2]);
  assert.doesNotMatch(r.html, / on[a-z]+="| style="(?!--)/);
});

await test("strings: every language has English's keys and {names}, nothing empty, no HTML", () => {
  const flat = (o: object, p = ""): [string, string][] => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [[p + k, v] as [string, string]] : flat(v, p + k + ".")));
  const want = flat(en);
  for (const [lang, s] of Object.entries(LANGS)) {
    const have = new Map(flat(s));
    assert.deepEqual([...have.keys()].sort(), want.map(([k]) => k).sort(), lang);
    for (const [k, v] of want) {
      const t = have.get(k)!;
      assert.ok(t.trim() && !/[<>]/.test(t) && (t.match(/\*/g) || []).length % 2 === 0, `${lang} ${k}`);
      const names = (x: string) => [...x.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
      assert.deepEqual(names(t), names(v), `${lang} ${k}`);
      // Buttons and menus inside the AI apps: as the app names them
      const bold = (x: string) => [...x.matchAll(/\*([^*]+)\*/g)].map((m) => m[1]).sort();
      if (/^(connect|done)\./.test(k)) assert.deepEqual(bold(t), bold(v), `${lang} ${k}`);
    }
  }
  assert.equal(rich("Click *+* in {ai}", { ai: "<b>" }), "Click <strong>+</strong> in &lt;b&gt;");
  assert.equal(fill("{a} {b}", { a: "1" }), "1 {b}");
});

await test("/help: \"Still stuck?\" counts the stop and the AI, on the founder too when signed in; the connect and done pages link it", async () => {
  main.exec("DELETE FROM start_count; DELETE FROM funnel_event");
  const b = new Browser(CHROME, FIRMKIT);
  assert.ok((await (await b.get("/help")).text()).includes("Where are you stuck?"));
  assert.equal((await b.post("/api/help/stuck", { stop: "asks", ai: "claude" })).status, 204);
  assert.deepEqual(q("SELECT step, detail, brand, n FROM start_count").map((r) => ({ ...r })), [{ step: "stuck", detail: "asks:claude", brand: "firmkit", n: 1 }]);
  assert.equal(q("SELECT * FROM funnel_event").length, 0);
  // Only our own stops and AIs, only from our own pages
  for (const x of [{ stop: "evil", ai: "claude" }, { stop: "asks", ai: "toString" }, {}]) assert.equal((await b.post("/api/help/stuck", x as Record<string, string>)).status, 400);
  assert.notEqual((await b.post("/api/help/stuck", { stop: "asks", ai: "claude" }, { "sec-fetch-site": "cross-site" })).status, 204);
  assert.equal((await b.get("/api/help/stuck")).status, 405);
  assert.equal(count("stuck", "asks:claude"), 1);
  const s = new Browser();
  await signIn(s, "stuck@example.com");
  await s.post("/api/help/stuck", { stop: "admin", ai: "chatgpt" });
  assert.deepEqual(q("SELECT user_id, kind, feature FROM funnel_event WHERE kind = 'stuck'").map((r) => ({ ...r })), [{ user_id: userId("stuck@example.com"), kind: "stuck", feature: "admin:chatgpt" }]);
  await s.post("/start/ai", { ai: "claude" });
  assert.ok((await (await s.get("/start/connect/claude")).text()).includes('href="/help?ai=claude#connect"'));
  assert.ok((await (await s.get("/start/connect/claude")).text()).includes('href="/help?ai=claude#admin"'));
  grant("stuck@example.com", "Claude");
  assert.ok((await (await s.get("/start/done")).text()).includes('href="/help?ai=claude#nothing"'));
  // Voice: the two settings, and what Confirm in the chat leaves in the browser
  const help = await (await b.get("/help")).text();
  assert.ok(help.includes('id="voice"') && help.includes("I want to use it by voice") && help.includes("Still in the browser: rules, your first card"));
  // "Always allow is on": theirs to say, on the dashboard's Next line; only that answer, only from our own pages
  await s.post("/api/step/said", { what: "evil" });
  await s.post("/api/step/said", { what: "allow" }, { "sec-fetch-site": "cross-site" });
  assert.equal(q("SELECT * FROM funnel_event WHERE kind = 'voice'").length, 0);
  await s.post("/api/step/said", { what: "allow" });
  assert.deepEqual(q("SELECT user_id, feature FROM funnel_event WHERE kind = 'voice'").map((r) => ({ ...r })), [{ user_id: userId("stuck@example.com"), feature: "allow" }]);
});

await test("counted: people's steps, not bots, prefetches or our own links; the numbers per day and per AI", async () => {
  main.exec("DELETE FROM start_count; DELETE FROM start_device; DELETE FROM start_flow; DELETE FROM funnel_event; DELETE FROM mcp_grant");
  const p = new Browser();
  await p.get("/");
  await new Browser("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)").get("/");
  await new Browser("curl/8.0").get("/start");
  await new Browser().req("/", { headers: { "sec-purpose": "prefetch" } });
  await new Browser().req("/", { headers: { "sec-fetch-mode": "" } });
  await p.req("/", { headers: { referer: ORIGIN + "/pricing" } });
  await p.get("/start");
  // The questions' old address: not counted
  await p.get("/start/new");
  await signIn(p, "tea@example.com");
  await p.post("/start/ai", { ai: "chatgpt" });
  await p.post("/start/ai", { ai: "claude" });
  await p.req("/api/start/install", { method: "POST", body: "claude", headers: { "sec-fetch-site": "same-origin" } });
  await p.req("/api/start/install", { method: "POST", body: "evil", headers: { "sec-fetch-site": "same-origin" } });
  await new Promise((r) => setTimeout(r, 5));
  const g = grant("tea@example.com", "Claude");
  const cols = q(`PRAGMA table_info(mcp_call)`).map((c) => c.name);
  assert.ok(cols.includes("grant_id"));
  main.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, ok, ms) VALUES (?, '', ?, 'Claude', 'whoami', 1, 5)`).run(new Date().toISOString(), g);
  assert.deepEqual([count("seen", "Typed in or not sent"), count("start"), count("signin", "email")], [1, 1, 1]);
  const r = await startFunnel(DB, 30);
  assert.deepEqual(r.total, { seen: 1, start: 1, signin: 1, signedUp: 1, ai: 1, install: 1, connected: 1, firstCall: 1, built: 0 });
  assert.deepEqual(r.funnel.map((f) => [f.step, f.n]), [["start", 1], ["signedIn", 1], ["ai", 1], ["install", 1], ["connected", 1], ["firstCall", 1], ["routine", 0]]);
  assert.equal(r.perDay.length, 1);
  assert.deepEqual(r.langs, [{ lang: "en", seen: 1, signedUp: 1 }]);
  assert.deepEqual(r.byAi, [
    { ai: "Claude", chosen: 1, install: 1, connected: 1, firstCall: 1, built: 0 },
    { ai: "ChatGPT", chosen: 1, install: 0, connected: 0, firstCall: 0, built: 0 }
  ]);
  assert.ok(!JSON.stringify(r).includes("tea@") && !JSON.stringify(q("SELECT * FROM start_count")).includes("203.0.113"));
  // The same steps per kind of browser: no address, no user agent kept
  assert.deepEqual(r.byDevice, [{ device: "computer", seen: 1, start: 1, in: 1, ai: 2 }]);
  assert.ok(!/203\.0\.113|Mozilla/.test(JSON.stringify(q("SELECT * FROM start_device"))));
  // Asked, then built: one that failed doesn't count
  const call = main.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, ok, ms) VALUES (?, '', ?, 'Claude', ?, ?, 5)`);
  call.run(new Date().toISOString(), g, "deployApp", 0);
  assert.equal((await startFunnel(DB, 30)).total.built, 0);
  call.run(new Date().toISOString(), g, "deployApp", 1);
  call.run(new Date().toISOString(), g, "createCompany", 1);
  const built = await startFunnel(DB, 30);
  assert.deepEqual([built.total.firstCall, built.total.built, built.byAi[0].built], [1, 1, 1]);
  assert.deepEqual(BUILT_TOOLS.filter((t) => !TOOL_META[t] || TOOL_META[t].annotations.readOnlyHint), []);
  // The routine: only a run by itself. A later step counts as the ones
  // before it; the invited and the owner don't count
  const ran = main.prepare(`INSERT INTO ideas_run (user_id, day, asked, at, grant_id) VALUES (?, ?, ?, ?, ?)`);
  const tea = userId("tea@example.com");
  ran.run(tea, "2026-12-01", 1, new Date().toISOString(), g);
  const steps = async (leaveOut?: string[]) => (await startFunnel(DB, 30, Date.now(), leaveOut)).funnel.map((f) => f.n);
  assert.deepEqual(await steps(), [1, 1, 1, 1, 1, 1, 0]);
  ran.run(tea, "2026-12-02", 0, new Date().toISOString(), g);
  assert.deepEqual(await steps(), [1, 1, 1, 1, 1, 1, 1]);
  const missed = main.prepare(`SELECT * FROM funnel_event WHERE user_id = ? AND kind = 'start_install'`).all(tea).length;
  assert.ok(missed);
  main.prepare(`DELETE FROM funnel_event WHERE user_id = ? AND kind = 'start_install'`).run(tea);
  assert.deepEqual(await steps(), [1, 1, 1, 1, 1, 1, 1], "connected without a click we saw");
  assert.deepEqual(await steps(["tea@example.com"]), [1, 0, 0, 0, 0, 0, 0], "the owner");
  main.prepare(`UPDATE start_flow SET method = 'invite' WHERE user_id = ?`).run(tea);
  assert.deepEqual((await steps()).slice(1), [0, 0, 0, 0, 0, 0], "invited");
  // Of the invited: who saw the step for their socials, what they did there, and who then reached an AI
  const invited = async () => (await startFunnel(DB, 30)).invited;
  assert.deepEqual(await invited(), { joined: 1, ai: 1, socials: { shown: 0, connected: 0, skipped: 0, continued: 0, ai: 0 } });
  for (const feature of ["shown", "skipped"]) await recordFunnel(DB, tea, "start_socials", { feature });
  assert.deepEqual(await invited(), { joined: 1, ai: 1, socials: { shown: 1, connected: 0, skipped: 1, continued: 0, ai: 1 } });
  // (a row from before 16 December 2026 has the questions' answer: it counts as before)
  main.prepare(`UPDATE start_flow SET method = 'idea' WHERE user_id = ?`).run(tea);
  // A week next to the one before: no day in both, and only what was reached by its end
  const DAY = 86400_000;
  const week = async (now: number) => (await startFunnel(DB, 7, now)).funnel.map((f) => f.n);
  assert.deepEqual(await week(Date.now()), [1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(await week(Date.now() - 7 * DAY), [0, 0, 0, 0, 0, 0, 0]);
  const started = q(`SELECT started_at AS s FROM start_flow WHERE user_id = '${tea}'`)[0].s;
  main.prepare(`UPDATE start_flow SET started_at = ? WHERE user_id = ?`).run(new Date(Date.now() - 8 * DAY).toISOString(), tea);
  assert.deepEqual((await week(Date.now() - 7 * DAY)).slice(1), [1, 0, 0, 0, 0, 0], "the rest came a week later");
  main.prepare(`UPDATE start_flow SET started_at = ? WHERE user_id = ?`).run(started, tea);
});

await test("the kind of browser, by its user agent: the apps' own browsers, phones and computers (for the counts only)", () => {
  const of = (ua: string, headers: Record<string, string> = {}) => deviceOf(new Request("https://openpolsia.com/start", { headers: { "user-agent": ua, ...headers } }));
  const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22F76";
  const android = "Mozilla/5.0 (Linux; Android 15; SM-S921B Build/AP3A.240905.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.34 Mobile Safari/537.36";
  const cases: [string, string][] = [
    [`${ios} Twitter for iPhone/11.20`, "x"],
    [`${android} TwitterAndroid`, "x"],
    [`${ios} Instagram 410.0.0.28.71 (iPhone16,2; iOS 18_5; en_US; en; scale=3.00; 1290x2796; 829365402)`, "instagram"],
    [`${android} Instagram 410.0.0.53.71 Android (35/15; 480dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945; en_US; 830240012)`, "instagram"],
    [`${ios} [FBAN/FBIOS;FBAV/530.0.0.41.106;FBBV/770521510;FBDV/iPhone16,2;FBMD/iPhone;FBSN/iOS;FBSV/18.5;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/80]`, "facebook"],
    [`${android} [FB_IAB/FB4A;FBAV/530.0.0.48.74;]`, "facebook"],
    [`${ios} LinkedInApp/9.31.2170`, "linkedin"],
    [`${android} LinkedInApp`, "linkedin"],
    [`${ios} musical_ly_41.2.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US ByteFullLocale/en`, "tiktok"],
    [`${android} trill_410205 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/41.2.5 ByteLocale/en BytedanceWebview/d8a21c6`, "tiktok"],
    [`${ios} Barcelona 403.0.0.24.86 (iPhone16,2; iOS 18_5; en_US; en; scale=3.00; 1290x2796; 820468155) NW/3`, "threads"],
    [`${android} Barcelona 403.0.0.30.79 Android (35/15; 480dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945; en_US; 820468193)`, "threads"],
    [`${ios} Snapchat/13.48.0.44 (like Safari/8621.2.5.10.8, panda)`, "snapchat"],
    [ios, "app"],
    [android, "app"],
    [IPHONE, "phone"],
    [ANDROID, "phone"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1", "phone"],
    [CHROME, "computer"]
  ];
  assert.deepEqual(cases.map(([ua]) => of(ua)), cases.map(([, d]) => d));
  assert.equal(of(CHROME, { "sec-ch-ua-mobile": "?1" }), "phone");
});

await test("onboarding: who came in, each by one way (the one that came first), at the steps reached by the period's end; each brand apart; the kind of site a view came from", async () => {
  assert.deepEqual([sourceName("www.google.nl"), sourceName("t.co"), sourceName("github.com"), sourceName("news.ycombinator.com"), sourceName("claude.ai"), sourceName("example.org"), sourceName("", "twitter"), sourceName(null)], ["Google", "X", "GitHub", "Hacker News", "AI chat", "Other sites", "X", "Typed in or not sent"]);
  // Each network and engine by name, also by its apps' link hosts
  const named: [string, string][] = [
    ["vm.tiktok.com", "TikTok"],
    ["l.instagram.com", "Instagram"],
    ["lm.facebook.com", "Facebook"],
    ["m.facebook.com", "Facebook"],
    ["www.threads.net", "Threads"],
    ["threads.com", "Threads"],
    ["bsky.app", "Bluesky"],
    ["m.youtube.com", "YouTube"],
    ["youtu.be", "YouTube"],
    ["old.reddit.com", "Reddit"],
    ["www.producthunt.com", "Product Hunt"],
    ["news.ycombinator.com", "Hacker News"],
    ["www.bing.com", "Bing"],
    ["duckduckgo.com", "DuckDuckGo"],
    ["search.yahoo.com", "Other search"],
    ["chatgpt.com", "ChatGPT"],
    ["www.perplexity.ai", "Perplexity"],
    ["gemini.google.com", "AI chat"],
    ["www.copilot.com", "AI chat"],
    ["copilot.microsoft.com", "AI chat"],
    ["www.meta.ai", "AI chat"],
    ["chat.mistral.ai", "AI chat"],
    ["chat.deepseek.com", "AI chat"],
    ["duck.ai", "AI chat"],
    ["notcopilot.com", "Other sites"]
  ];
  assert.deepEqual(named.map(([h]) => sourceName(h)), named.map(([, s]) => s));
  assert.deepEqual(["chatgpt.com", "ig", "TikTok", "producthunt", "bsky", "newsletter", "Copilot", "gemini", "claude.ai", "perplexity.ai"].map((u) => sourceName(null, u)), ["ChatGPT", "Instagram", "TikTok", "Product Hunt", "Bluesky", "Other sites", "AI chat", "AI chat", "AI chat", "Perplexity"]);
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, createdAt TEXT, brand TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, brand TEXT);
    CREATE TABLE eval_company (id TEXT PRIMARY KEY);
    CREATE TABLE company_invite (id TEXT, company_id TEXT, email TEXT, created_at TEXT, accepted_at INTEGER, accepted_by TEXT, revoked_at INTEGER);
    CREATE TABLE signup_source (user_id TEXT PRIMARY KEY, referrer_host TEXT, utm_source TEXT, mcp_client TEXT, first_seen_at TEXT, landing_path TEXT);
    CREATE TABLE start_count (day TEXT, step TEXT, detail TEXT, brand TEXT, lang TEXT, n INTEGER);
    CREATE TABLE mcp_grant (id TEXT, user_id TEXT, created_at TEXT);`);
  const now = Date.parse("2026-12-13T12:00:00Z");
  const at = "2026-12-12T10:00:00.000Z";
  const later = "2026-12-12T10:00:01.000Z";
  db.exec(`INSERT INTO company VALUES ('fk', 'firmkit'), ('op', NULL);
    INSERT INTO "user" VALUES ('old', 'old@example.com', '2026-01-01T00:00:00.000Z', NULL), ('ann', 'ann@example.com', '${later}', 'firmkit'), ('bob', 'bob@example.com', '${at}', 'openpolsia'), ('cat', 'cat@example.com', '${at}', 'firmkit'), ('dan', 'dan@example.com', '${at}', NULL), ('eve', 'eve@example.com', '${at}', 'firmkit'), ('fay', 'fay@example.com', '${later}', NULL);
    INSERT INTO company_invite VALUES ('i1', 'fk', 'ann@example.com', '${at}', ${Date.parse(at) + 1000}, 'ann', NULL), ('i2', 'fk', 'old@example.com', '${at}', NULL, NULL, NULL), ('i3', 'op', 'nobody@example.com', '${at}', NULL, NULL, NULL), ('i4', 'op', 'gone@example.com', '${at}', NULL, NULL, 1),
      ('i5', 'fk', 'eve@example.com', '${later}', ${Date.parse(at) + 2000}, 'eve', NULL), ('i6', 'op', 'fay@example.com', '${at}', NULL, NULL, NULL);
    INSERT INTO mcp_grant VALUES ('g1', 'ann', '${at}'), ('g2', 'bob', '${at}');
    INSERT INTO signup_source (user_id, referrer_host, utm_source, mcp_client) VALUES ('bob', NULL, NULL, 'Claude'), ('cat', NULL, NULL, 'Claude'), ('dan', 'www.google.com', NULL, NULL);
    INSERT INTO start_count VALUES ('2026-12-12', 'ref', 'makers-x', 'firmkit', 'en', 900), ('2026-12-12', 'seen', 'Google', 'firmkit', 'en', 3), ('2026-12-12', 'seen', 'X', 'openpolsia', 'en', 2);`);
  // Each person once, by the way that came first: eve made her account on
  // the website and was handed a company after it, so she stays there; fay,
  // invited and not accepted, made her own account the same week: there only
  const people = await cameIn(d1(db), 7, now);
  const way = (w: string) => people.filter((p) => p.way === w).map((p) => p.user ?? "-").sort();
  assert.deepEqual([way("home"), way("direct"), way("invite")], [["dan", "eve", "fay"], ["bob", "cat"], ["-", "ann"]], "the one who had an account, the revoked one and the one counted by her own account left out");
  const after = "2026-12-20T00:00:00.000Z";
  const m = new Map<string, Milestones>([
    ["ann", { connected: at, used: at }],
    ["bob", { connected: at }],
    ["dan", { connected: after }],
    ["eve", { connected: at, used: at, live: at, ideasOn: at, payDone: at, paid: at, social: at, posted: at, voice: at }]
  ]);
  const rows = await onboarding(d1(db), m, 7, now);
  assert.deepEqual(rows.map((r) => [r.step, r.n]), [["cameIn", 7], ["signedIn", 6], ["connected", 3], ["firstCall", 2], ["live", 1], ["ideasOn", 1], ["payDone", 1], ["paid", 1], ["social", 1], ["posted", 1], ["voice", 1]], "a step after the period's end not yet");
  assert.deepEqual(rows[0].ways, { home: 3, direct: 2, invite: 2 });
  assert.deepEqual(rows[0].byBrand, { openpolsia: 4, firmkit: 3 });
  const owner = await onboarding(d1(db), m, 7, now, ["ann@example.com"]);
  assert.deepEqual([owner[0].ways?.invite, owner[1].n], [1, 5], "the owner");
  const before = await onboarding(d1(db), m, 7, now - 7 * 86400_000);
  assert.ok(before.every((r) => r.n === 0));
  const b = await brandReport(d1(db), 7, now);
  assert.deepEqual(b.weeks[0], { week: "2026-12-07", views: { openpolsia: 2, firmkit: 3 }, signups: { openpolsia: 3, firmkit: 3 }, connected: { openpolsia: 1, firmkit: 1 } });
  const row = (s: string) => b.sources.find((x) => x.source === s);
  assert.deepEqual([row("Invite")?.signups, row("Straight from their AI")?.signups, row("Google")?.signups, row("X")?.views], [{ openpolsia: 0, firmkit: 1 }, { openpolsia: 1, firmkit: 1 }, { openpolsia: 1, firmkit: 0 }, { openpolsia: 2, firmkit: 0 }], "an invite after the account isn't how they came");
  // From 19 December a view is a person's, not every page load
  db.exec(`INSERT INTO start_count VALUES ('2026-12-19', 'ref', 'makers-x', 'firmkit', 'en', 900), ('2026-12-18', 'seen', 'X', 'firmkit', 'en', 5), ('2026-12-19', 'seen', 'X', 'firmkit', 'en', 70), ('2026-12-19', 'person', 'X', 'firmkit', 'en', 4)`);
  const people19 = await brandReport(d1(db), 7, Date.parse("2026-12-20T12:00:00Z"));
  assert.deepEqual([people19.weeks[0].views!.firmkit, people19.sources.find((x) => x.source === "X")!.views.firmkit], [9, 9]);
  assert.ok(b.weeks.slice(1).every((x) => x.views === null) && brandSection(b).includes("Firmkit"));
  const html = onboardingSection(rows, before);
  assert.ok(!html.includes("@") && onboardingSection(null).includes("Not available") && html.includes("7 days before"));
  assert.ok(html.indexOf("Came in") < html.indexOf("Website (Start or a door form) <strong>3</strong>") && html.indexOf("Invite / handover") < html.indexOf("<td>Signed in") && html.indexOf("Allowed") < html.indexOf("Social connected") && html.indexOf("Social connected") < html.indexOf("Ready for voice"));
  assert.ok(html.includes("<td><strong>6</strong></td><td>86%</td>"), "signed in: its share of all who came in");
});

await test("the sign-up funnel: page seen per brand, website sign-ups only, the interview by AI, its two branches (connect, plan), the old flow's steps, proven Always allow only; per day; the section", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, createdAt TEXT, brand TEXT);
    CREATE TABLE company_invite (id TEXT, company_id TEXT, email TEXT, created_at TEXT, accepted_at INTEGER, accepted_by TEXT, revoked_at INTEGER);
    CREATE TABLE signup_source (user_id TEXT PRIMARY KEY, referrer_host TEXT, utm_source TEXT, mcp_client TEXT);
    CREATE TABLE start_count (day TEXT, step TEXT, detail TEXT, brand TEXT, lang TEXT, n INTEGER);
    CREATE TABLE funnel_event (user_id TEXT, kind TEXT, feature TEXT, company_id TEXT, first_at TEXT, last_at TEXT, hits INTEGER);
    CREATE TABLE first_plan (user_id TEXT PRIMARY KEY, summary TEXT, plan TEXT, created_at TEXT, updated_at TEXT, source TEXT);
    CREATE TABLE mcp_grant (id TEXT, user_id TEXT, created_at TEXT, ref TEXT);
    CREATE TABLE mcp_call (at TEXT, grant_id TEXT, tool TEXT, ok INTEGER);`);
  const now = Date.parse("2026-12-18T12:00:00Z");
  const today = "2026-12-18T09:00:00.000Z";
  const old = "2026-12-15T09:00:00.000Z";
  const later = "2026-12-18T10:00:00.000Z";
  db.exec(`INSERT INTO "user" VALUES ('ann', 'ann@example.com', '${today}', 'firmkit'), ('bob', 'bob@example.com', '${today}', NULL), ('cat', 'cat@example.com', '${old}', 'openpolsia'),
      ('dan', 'dan@example.com', '${today}', 'firmkit'), ('gil', 'gil@example.com', '${today}', 'firmkit'), ('eve', 'eve@example.com', '${today}', 'firmkit'),
      ('fay', 'fay@example.com', '${today}', 'firmkit'), ('own', 'admin@example.com', '${today}', 'firmkit'), ('pre', 'pre@example.com', '2026-11-01T00:00:00.000Z', 'firmkit');
    INSERT INTO signup_source VALUES ('eve', NULL, NULL, 'Claude'), ('ann', 'www.google.com', NULL, NULL);
    INSERT INTO company_invite VALUES ('i1', 'co', 'fay@example.com', '2026-12-17T00:00:00.000Z', 1, 'fay', NULL);
    INSERT INTO start_count VALUES ('2026-12-18', 'ref', 'makers-x', 'firmkit', 'en', 900), ('2026-12-18', 'person', 'Google', 'firmkit', 'en', 10), ('2026-12-18', 'person', 'X', 'openpolsia', 'en', 4), ('2026-12-18', 'seen', 'X', 'openpolsia', 'en', 90), ('2026-12-18', 'start', '', 'firmkit', 'en', 5), ('2026-12-18', 'start', '', 'openpolsia', 'nl', 2),
      ('2026-12-18', 'connector', 'claude', 'firmkit', 'en', 3), ('2026-12-18', 'connector', 'page', 'firmkit', 'en', 6), ('2026-12-18', 'signin', 'email', 'firmkit', 'en', 9), ('2026-12-10', 'seen', '', 'firmkit', 'en', 50);
    INSERT INTO funnel_event VALUES ('ann', 'interview_ai', 'claude', NULL, '${later}', '${later}', 1), ('ann', 'interview_connect', 'claude', NULL, '${later}', '${later}', 1),
      ('bob', 'interview_ai', 'grok-bot', NULL, '${later}', '${later}', 1), ('dan', 'interview_ai', 'claude', NULL, '${later}', '${later}', 1), ('gil', 'interview_ai', 'grok-bot', NULL, '${later}', '${later}', 1),
      ('cat', 'start_ai', 'chatgpt', NULL, '${old}', '${old}', 1), ('cat', 'start_install', 'chatgpt', NULL, '${old}', '${old}', 1),
      ('eve', 'interview_ai', 'claude', NULL, '${later}', '${later}', 1), ('own', 'interview_ai', 'claude', NULL, '${later}', '${later}', 1),
      ('ann', 'start_fetched', 'claude', NULL, '${later}', '${later}', 1), ('bob', 'start_fetched', 'other', NULL, '${later}', '${later}', 2), ('dan', 'start_fetched', 'claude', NULL, '2026-12-19T01:00:00.000Z', '2026-12-19T01:00:00.000Z', 1),
      ('eve', 'start_fetched', 'claude', NULL, '${later}', '${later}', 1), ('own', 'start_fetched', 'claude', NULL, '${later}', '${later}', 1),
      ('ann', 'ai_missing', 'chatgpt', NULL, '${later}', '${later}', 3), ('cat', 'ai_missing', 'other', NULL, '${old}', '${old}', 1), ('own', 'ai_missing', 'chatgpt', NULL, '${later}', '${later}', 1);
    INSERT INTO first_plan VALUES ('bob', 's', 'p', '${later}', '${later}', 'email'), ('dan', 's', 'p', '${later}', '${later}', NULL), ('eve', 's', 'p', '${later}', '${later}', 'email');
    INSERT INTO mcp_grant VALUES ('g1', 'ann', '${later}', 'interview'), ('g2', 'cat', '${old}', NULL), ('g3', 'gil', '${later}', 'interview'), ('g4', 'eve', '${today}', NULL);
    INSERT INTO mcp_call VALUES ('${later}', 'g1', 'whoami', 1), ('${later}', 'g4', 'whoami', 1);`);
  const m = new Map<string, Milestones>([
    ["ann", { connected: later, used: later, ideasOn: later, allowSeen: later }],
    ["cat", { connected: old, used: old, allowSaid: old }],
    ["dan", { ideasOn: "2026-12-30T00:00:00.000Z" }],
    ["eve", { ideasOn: later, allowSeen: later }]
  ]);
  const r = await signupFunnel(d1(db), m, 7, now, ["admin@example.com"]);
  const n = Object.fromEntries(r.steps.map((s) => [s.step, s.n]));
  assert.deepEqual(r.steps.map((s) => s.step), [...SIGNUP_STEPS]);
  assert.deepEqual(n, { seen: 14, start: 7, signedUp: 5, interview: 5, read: 2, connect: 3, plan: 2, connected: 3, firstCall: 2, ideasOn: 1, allow: 1 }, "website sign-ups only (not from an AI, not invited, not us); the old flow's AI chosen and Install count; Grok Bot's own connect; said isn't proven; a read after the period isn't in it");
  assert.deepEqual([r.readBy, r.signUpBy], [{ claude: 1, grokBot: 0, other: 1 }, { start: 5, aiSignIn: 1 }], "AI read it per AI; the AI sign-in counted apart (not invited, not us)");
  const by = (s: string) => r.steps.find((x) => x.step === s)!.byBrand;
  assert.deepEqual([by("seen"), by("start"), by("signedUp"), by("connect")], [{ openpolsia: 4, firmkit: 10 }, { openpolsia: 2, firmkit: 5 }, { openpolsia: 2, firmkit: 3 }, { openpolsia: 1, firmkit: 2 }], "page seen per brand; a NULL brand is OpenPolsia");
  assert.deepEqual(r.chatgpt, { tapped: 1, only: 0 }, "ChatGPT tapped: people, each once, not us; ann opened Claude too");
  assert.deepEqual([r.interviewBy, r.planBy, r.connectSignedOut, r.addSeen], [{ claude: 2, grokBot: 2, other: 1 }, { emailed: 1, pasted: 1 }, 3, 6]);
  assert.deepEqual(r.perDay.map((d) => d.day), ["2026-12-18", "2026-12-17", "2026-12-16", "2026-12-15", "2026-12-14", "2026-12-13", "2026-12-12"], "every day, newest first");
  assert.deepEqual([r.perDay[0].signedUp, r.perDay[0].seen, r.perDay[0].connect, r.perDay[0].connectSignedOut, r.perDay[3].signedUp, r.perDay[3].connect, r.perDay[3].firstCall], [4, 14, 2, 3, 1, 1, 1], "by the day of the account");
  assert.deepEqual([r.loads, r.peopleFrom, r.perDay[0].loads], [90, "2026-12-19", 90], "every page load apart, and since when people are told apart");
  assert.ok(!JSON.stringify(r).includes("@"));
  const html = signupFunnelSection(r);
  assert.ok(html.includes("Sign-up funnel (last 7 days)") && !html.includes("@") && signupFunnelSection(null).includes("Not available"));
  const order = ["Page seen", "Start", "Signed up", "Interview opened", "AI read it", "Connect clicked","Plan emailed (or pasted, before 18 Dec)", "Connected", "First message", "Daily ideas on", "Always allow proven"].map((w) => html.indexOf(w, html.indexOf("</thead>")));
  assert.ok(order.every((i, k) => i > 0 && (!k || i > order[k - 1])), "the steps in order");
  assert.ok(/Page seen<span class="tipbox"[^]*?<\/span><\/span><\/small><\/td><td><strong>14<\/strong><\/td><td>10<\/td><td>4<\/td>/.test(html), "page seen: Firmkit, then OpenPolsia");
  assert.ok(html.includes("Claude 2 · Grok Bot 2 · other (old) 1") && html.includes("emailed 1 · pasted 1") && html.includes("+3 signed out · /add seen 6"));
  assert.ok(html.includes("Claude 1 · Grok Bot 0 · other 1") && html.includes("via /start 5 · via the AI sign-in 1"), "AI read it per AI; sign-ups by way");
  // Every step (and each split under one) says how it is measured, at once on hover or a tap: a CSS tooltip, no title attribute
  for (const step of SIGNUP_STEPS) {
    const [name, how] = SIGNUP_WORDS[step];
    assert.ok(how.length > 40 && html.includes(`${name.replace(/&/g, "&amp;")}<span class="tipbox" role="tooltip">`), `${step}: its hover`);
  }
  assert.equal((html.match(/<span class="tip(?: end)?" tabindex="0">/g) ?? []).length, SIGNUP_STEPS.length + 6 + 1, "every step, the six splits and the % column");
  assert.ok(!/<tr title=|<th title=|<small title=/.test(html), "no native title delay");
  assert.ok(/\.tip:hover \.tipbox,\.tip:focus \.tipbox/.test(TIP_CSS) && !/transition/.test(TIP_CSS), "shown at once on hover and on focus (a tap)");
  assert.ok(/↳ <span class="tip" tabindex="0">Connect clicked.*?<td><strong>3<\/strong><\/td><td>2<\/td><td>1<\/td><td>60%<\/td>/.test(html) && /↳ <span class="tip" tabindex="0">Plan emailed.*?<td>40%<\/td>/.test(html), "the branches: of Interview opened");
  assert.ok(/>AI read it<span.*?<td><strong>2<\/strong><\/td><td>1<\/td><td>1<\/td><td>40%<\/td>/.test(html), "AI read it: of Interview opened");
  assert.ok(/>Connected<span class="tipbox"[^>]*>[^<]*<\/span><\/span><\/td><td><strong>3<\/strong><\/td><td>2<\/td><td>1<\/td><td>100%<\/td>/.test(html), "connected: of Connect clicked");
});

await test("who comes: Start on the home page counted (its window, or the link where there is none), each step per system, no user agent kept", async () => {
  main.exec("DELETE FROM start_count; DELETE FROM start_device");
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
  const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
  assert.deepEqual(
    [IPHONE, ANDROID, "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Mozilla/5.0 (X11; Linux x86_64)", "", null].map(systemOf),
    ["iphone", "android", "windows", "mac", "other", "other", "other"]
  );
  const same = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
  // Seen by a person: the page's script says so, with where they came from
  const person = (b: Browser, fields: Record<string, string>, headers: Record<string, string> = same) => b.req("/api/start/person", { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", ...headers } });
  const reader = new Browser(IPHONE);
  assert.equal((await person(reader, { from: "https://www.google.com", utm_source: "", lang: "pt-BR" })).status, 204);
  await person(reader, { from: "", utm_source: "", lang: "<b>" });
  await person(reader, { from: "https://www.google.com" }, { "sec-fetch-site": "cross-site" });
  await person(new Browser("curl/8.0"), { from: "https://www.google.com" });
  await person(reader, { from: "x".repeat(3000) });
  assert.equal((await reader.get("/api/start/person")).status, 405);
  assert.deepEqual(q("SELECT detail, lang, n FROM start_count WHERE step = 'person' ORDER BY detail").map((r) => ({ ...r })), [{ detail: "Google", lang: "pt-br", n: 1 }, { detail: "Typed in or not sent", lang: "en", n: 1 }]);
  main.exec("DELETE FROM start_count WHERE step = 'person'");
  const press = (b: Browser, headers: Record<string, string> = same) => b.req("/api/start/pressed", { method: "POST", headers });
  const phone = new Browser(IPHONE);
  await phone.get("/");
  assert.equal((await press(phone)).status, 204);
  // Not ours, a bot, or a GET: nothing
  await press(phone, { "sec-fetch-site": "cross-site" });
  await press(phone, {});
  await press(new Browser("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"));
  assert.equal((await phone.get("/api/start/pressed")).status, 405);
  // No window there: the link itself, from our page only (not from an email)
  const android = new Browser(ANDROID);
  const link = await android.req("/start/interview", { headers: { "sec-fetch-site": "same-origin" } });
  assert.ok(link.headers.get("location")?.includes("/sign-in?next=%2Fstart%2Finterview"));
  await android.req("/start/interview", { headers: { "sec-fetch-site": "none" } });
  await android.req("/start/interview", { headers: { "sec-fetch-site": "cross-site" } });
  await android.post("/sign-in", { next: "/start/interview", via: "email", email: "droid@example.com" });
  assert.deepEqual([count("seen", "Typed in or not sent"), count("start", "interview"), count("signin", "interview-email")], [1, 2, 1]);
  const rows = q("SELECT step, device, SUM(n) AS n FROM start_device GROUP BY step, device ORDER BY step, device").map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { step: "os:person", device: "iphone", n: 2 },
    { step: "os:signin", device: "android", n: 1 },
    { step: "os:start", device: "android", n: 1 },
    { step: "os:start", device: "iphone", n: 1 },
    { step: "seen", device: "phone", n: 1 }
  ]);
  assert.ok(!/Mozilla|203\.0\.113/.test(JSON.stringify(q("SELECT * FROM start_device"))));
  // /start's own report is as it was: the interview's Starts have no start_flow row
  const old = await startFunnel(DB, 7);
  assert.deepEqual(old.byDevice, [{ device: "phone", seen: 1, start: 0, in: 0, ai: 0 }]);
  assert.deepEqual([old.total.seen, old.total.start, old.total.signin], [1, 0, 0]);
});

await test("who comes, the numbers and the pies: people by their first sign-in's device, the same people as the funnel; every source in one slice", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, createdAt TEXT, brand TEXT);
    CREATE TABLE "session" (id TEXT, "userId" TEXT, "createdAt" TEXT, "userAgent" TEXT);
    CREATE TABLE company_invite (id TEXT, company_id TEXT, email TEXT, created_at TEXT, accepted_at INTEGER, accepted_by TEXT, revoked_at INTEGER);
    CREATE TABLE signup_source (user_id TEXT PRIMARY KEY, referrer_host TEXT, utm_source TEXT, mcp_client TEXT);
    CREATE TABLE start_count (day TEXT, step TEXT, detail TEXT, brand TEXT, lang TEXT, n INTEGER);
    CREATE TABLE start_device (day TEXT, step TEXT, device TEXT, brand TEXT, n INTEGER);
    CREATE TABLE funnel_event (user_id TEXT, kind TEXT, feature TEXT, company_id TEXT, first_at TEXT, last_at TEXT, hits INTEGER);
    CREATE TABLE first_plan (user_id TEXT PRIMARY KEY, summary TEXT, plan TEXT, created_at TEXT, updated_at TEXT, source TEXT);
    CREATE TABLE mcp_grant (id TEXT, user_id TEXT, created_at TEXT, ref TEXT);
    CREATE TABLE mcp_call (at TEXT, grant_id TEXT, tool TEXT, ok INTEGER);`);
  const now = Date.parse("2026-12-18T12:00:00Z");
  const at = "2026-12-18T09:00:00.000Z";
  const then = "2026-12-18T10:00:00.000Z";
  db.exec(`INSERT INTO "user" VALUES ('ann', 'ann@example.com', '${at}', 'firmkit'), ('bob', 'bob@example.com', '${at}', NULL), ('cat', 'cat@example.com', '${at}', NULL), ('own', 'admin@example.com', '${at}', NULL);
    INSERT INTO "session" VALUES ('s2', 'ann', '${then}', 'Mozilla/5.0 (Windows NT 10.0)'), ('s1', 'ann', '${at}', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X)'), ('s3', 'bob', '${at}', 'Mozilla/5.0 (Macintosh)'), ('s4', 'own', '${at}', 'Mozilla/5.0 (Macintosh)');
    INSERT INTO start_device VALUES ('2026-12-17', 'os:person', 'iphone', 'firmkit', 6), ('2026-12-18', 'os:person', 'windows', 'firmkit', 2), ('2026-12-18', 'os:start', 'iphone', 'openpolsia', 3), ('2026-12-18', 'os:signin', 'iphone', 'openpolsia', 1), ('2026-12-18', 'seen', 'phone', 'firmkit', 9), ('2026-12-01', 'os:person', 'mac', 'firmkit', 50);
    INSERT INTO funnel_event VALUES ('ann', 'interview_ai', 'claude', NULL, '${then}', '${then}', 1), ('ann', 'interview_ai', 'grok-bot', NULL, '${then}', '${then}', 1), ('cat', 'start_ai', 'chatgpt', NULL, '${then}', '${then}', 1), ('own', 'interview_ai', 'grok-bot', NULL, '${then}', '${then}', 1);
    INSERT INTO mcp_grant VALUES ('g1', 'bob', '${then}', NULL);
    INSERT INTO mcp_call VALUES ('${then}', 'g1', 'whoami', 1);`);
  const r = await signupFunnel(d1(db), new Map(), 7, now, ["admin@example.com"]);
  const none = { seen: 0, start: 0, signin: 0, signedUp: 0, claude: 0, grokBot: 0, otherAi: 0, connected: 0, firstCall: 0 };
  assert.deepEqual(r.bySystem, [
    { system: "iphone", ...none, seen: 6, start: 3, signin: 1, signedUp: 1, claude: 1, grokBot: 1 },
    { system: "android", ...none },
    { system: "windows", ...none, seen: 2 },
    { system: "mac", ...none, signedUp: 1, connected: 1, firstCall: 1 },
    { system: "other", ...none, signedUp: 1, otherAi: 1 }
  ]);
  assert.equal(r.systemsFrom, "2026-12-17");
  assert.equal(r.bySystem.reduce((a, s) => a + s.signedUp, 0), r.steps.find((s) => s.step === "signedUp")!.n, "the funnel's people, each once");
  assert.ok(!/@|Mozilla/.test(JSON.stringify(r)));
  const source = (name: string, n: number) => ({ source: name, views: { openpolsia: 9, firmkit: 9 }, signups: { openpolsia: n, firmkit: 1 } });
  const slices = sourceSlices([source("Google", 2), source("Bing", 4), source("DuckDuckGo", 0), source("Other search", 3), source("Reddit", 0), source("Invite", 1), source("Typed in or not sent", 2), source("Not known", 0)]);
  assert.deepEqual(slices.map((s) => [s.name, s.n]), [["Google", 3], ["Bing", 5], ["Other search", 5], ["An AI", 0], ["Social", 1], ["Other sites, invites", 2], ["Typed in or not known", 4]]);
  assert.equal(new Set(slices.map((s) => s.colour)).size, slices.length);
  const pie = pieHTML("Sign-ups by source", slices);
  assert.equal((pie.match(/<path /g) ?? []).length, 6, "no slice for a source without sign-ups");
  assert.ok(pie.includes("<title>Bing: 5 (25%)</title>") && !pie.includes("An AI") && !pie.includes("NaN"));
  assert.ok(pieHTML("One", [{ name: "Only <b>", n: 4, colour: "#000" }]).includes("<circle") && !pieHTML("One", [{ name: "Only <b>", n: 4, colour: "#000" }]).includes("<b>"));
  assert.ok(pieHTML("Empty", []).includes("None yet"));
  const html = whoComesSection(r, { weeks: [], sources: [source("Google", 2)] });
  assert.ok(html.includes("People on the landing page by device") && html.includes("iPhone, iPad <strong>75%</strong>") && html.includes("counted per device since 2026-12-17") && !html.includes("@"));
  assert.ok(whoComesSection(null, null).includes("Not available") && whoComesSection(r, null).includes("<table>"));
});

await test("the onboarding table adds up: came in is the sum of its ways, each person in one; every step per brand is its number, never more than came in", () => {
  const brands = ["openpolsia", "firmkit"] as const;
  const people: Person[] = Array.from({ length: 60 }, (_, i) => ({ way: WAYS[i % 3], brand: brands[(i * 7) % 2], user: i % 5 === 4 && i % 3 === 2 ? null : `u${i}` }));
  const keys = ["connected", "used", "live", "ideasOn", "payDone", "paid", "social", "posted"] as const;
  const m = new Map<string, Milestones>(people.filter((p) => p.user).map((p, i) => [p.user!, Object.fromEntries(keys.filter((_, k) => (i * (k + 3)) % (k + 2) === 0).map((k) => [k, i % 4 ? "2026-12-12T00:00:00.000Z" : "2026-12-30T00:00:00.000Z"]))]));
  const rows = onboardingRows(people, m, "2026-12-14T00:00:00.000Z");
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  assert.equal(rows[0].step, "cameIn");
  assert.equal(sum(rows[0].ways!), rows[0].n, "came in = the sum of its ways");
  assert.equal(rows[0].n, people.length);
  for (const r of rows) {
    assert.equal(sum(r.byBrand), r.n, `${r.step}: the brands add up`);
    assert.ok(r.n <= rows[0].n, `${r.step}: not more than came in`);
    assert.equal(!!r.ways, r.step === "cameIn", "only came in is split by way");
  }
  assert.equal(rows[1].n, people.filter((p) => p.user).length, "signed in: who has an account");
});

await test("money per week: paid into wallets and used from them apart, credit we gave in neither; the fee per currency, live only; the old plan", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, createdAt TEXT)`);
  for (const m of ["0008_usage_metrics", "0009_usage_quantity", "0028_stripe_revenue", "0035_stripe_fee_refunded", "0055_wallet"]) db.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const at = "2026-12-05T10:00:00.000Z";
  db.prepare(`INSERT INTO "user" VALUES ('u1', 'a@example.com', ?), ('u2', 'b@trial.invalid', ?)`).run(at, at);
  const row = db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', ?, ?, ?, ?)`);
  ([["topup", 20], ["monthly", 50], ["refund", -5], ["card_bonus", 5], ["adjustment", 1], ["spend", -2], ["phone", -3.5], ["domain", -12], ["domain", 2]] as [string, number][]).forEach(([kind, usd], i) => row.run(kind, usd * 1e6, `r${i}`, at));
  const charge = db.prepare(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, fee, fee_refunded, created_at, updated_at) VALUES (?, 'c', ?, ?, 1000, ?, ?, ?, '')`);
  charge.run("c1", "live", "eur", 100, 20, at);
  charge.run("c2", "live", "usd", 50, 0, at);
  charge.run("c3", "test", "usd", 999, 0, at);
  // (5 December 2026 is a Saturday: the week of Monday 30 November)
  db.prepare(`INSERT INTO revenue_event (id, created_at, amount_usd, kind) VALUES ('i1', '2026-11-29T23:59:59.000Z', 50, 'subscription')`).run();
  db.prepare(`INSERT INTO usage_event (id, created_at, kind, cost_usd) VALUES ('e1', ?, 'chat', 1.5)`).run(at);
  db.exec(`CREATE TABLE usage_drift (company_id TEXT, day TEXT, metric TEXT, ours REAL, cloud REAL, settled INTEGER);
    INSERT INTO usage_drift VALUES ('c', '2026-12-05', 'cost_usd', 1, 2, 1), ('c', '2026-12-05', 'requests', 9, 9, 1), ('d', '2026-12-07', 'cost_usd', 1, 0.25, 0), ('d', '2026-11-22', 'cost_usd', 7, 7, 1)`);
  const rows = await moneyByWeek(d1(db), Date.parse("2026-12-13T23:59:00Z"), 3);
  assert.deepEqual(rows, [
    { week: "2026-12-07", plan: 0, walletIn: 0, walletUsed: 0, fee: "", cost: 0.25, signups: 0 },
    { week: "2026-11-30", plan: 0, walletIn: 65, walletUsed: 15.5, fee: "€0.80 · $0.50", cost: 3.5, signups: 1 },
    { week: "2026-11-23", plan: 50, walletIn: 0, walletUsed: 0, fee: "", cost: 0, signups: 0 }
  ]);
  assert.equal((await moneyByWeek(d1(db), Date.parse("2026-12-14T00:00:00Z"), 1))[0].week, "2026-12-14", "Monday");
  assert.ok(moneySection(rows).includes("€0.80 · $0.50") && moneySection(null).includes("Not available"));
});

await test("a new company's object is asked for first with a hint near its founder; no country, no hint", async () => {
  const b = new Browser();
  await signIn(b, "near@example.com");
  const user = { id: userId("near@example.com"), email: "near@example.com" };
  const country = (c: string | null) => main.prepare(`UPDATE "user" SET country = ? WHERE id = ?`).run(c, user.id);
  for (const [c, hint] of [["NL", "weur"], ["DE", "weur"], ["PL", "eeur"], ["ZA", "afr"], ["AE", "me"], ["US", null], ["CA", null], ["IN", null], ["AU", null], ["BR", null], ["ZZ", null], [null, null]] as const) {
    country(c);
    gets.length = 0;
    const made = await createCompanyRecord(env, user, "describe", "Kites", undefined);
    assert.deepEqual(gets, [{ id: made.id, opts: hint ? { locationHint: hint } : undefined }], String(c));
  }
  // The country can't be read: made as before, without a hint
  gets.length = 0;
  const noUsers = { ...env, DB: { ...DB, prepare: (sql: string) => { if (/^SELECT country/.test(sql)) throw new Error("D1 down"); return DB.prepare(sql); } } };
  const made = await createCompanyRecord(noUsers, user, "describe", "Kites", undefined);
  assert.deepEqual(gets, [{ id: made.id, opts: undefined }]);
});

await test("countries are in one place only; only company-place.ts gives a hint, and every new company row goes through it", () => {
  const codes = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].flatMap((x) => [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((y) => x + y));
  const list = [...readFileSync(join(ROOT, "src/platform/company-place.ts"), "utf8").matchAll(/: "([A-Z]{2}(?: [A-Z]{2})*)"/g)].flatMap((m) => m[1].split(" "));
  assert.equal(new Set(list).size, list.length, "no country twice");
  assert.deepEqual(codes.filter((c) => placeOf(c)).sort(), [...list].sort());
  const src = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => ({ f, s: readFileSync(join(ROOT, "src", f), "utf8") }));
  assert.deepEqual(src.filter(({ s }) => /COMPANY_DO[!?]?\.get\([^\n]*locationHint/.test(s)).map(({ f }) => f), ["platform/company-place.ts"]);
  // (company-trash.ts puts a deleted one's row back: its object exists)
  const inserts = src.filter(({ f, s }) => f !== "platform/company-trash.ts" && /INSERT INTO "company"/.test(s));
  assert.deepEqual(inserts.map(({ f }) => f).sort(), ["platform/admin.ts", "platform/companies.ts"]);
  for (const { f, s } of inserts) assert.match(s.slice(s.indexOf('INSERT INTO "company"')).match(/newCompanyObject\(|COMPANY_DO\.get\(/)![0], /newCompanyObject/, f);
});

await test("connecting an AI first (/oauth/authorize): Allow at once, in English, for everyone; nothing asked or stored about a first company; then /start goes on", async () => {
  if (!q(`SELECT 1 FROM sqlite_master WHERE name = 'company_invite'`).length) main.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));
  // A code without a company (0042; only its table here)
  main.exec("DROP TABLE mcp_code");
  main.exec(readFileSync(join(ROOT, "migrations/0042_mcp_sessions.sql"), "utf8").match(/CREATE TABLE mcp_code_new[\s\S]*?\n\);/)![0].replace("_new", "") + "ALTER TABLE mcp_code ADD COLUMN ref TEXT");
  main.prepare(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES ('op_flow', 'Agent', '["http://localhost:3000/cb"]', 'dcr', ?)`).run(new Date().toISOString());
  const path = "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: "op_flow", redirect_uri: "http://localhost:3000/cb", code_challenge: "c".repeat(43), code_challenge_method: "S256" });
  const open = async (b: Browser) => (await b.get(path)).text();
  const allows = (html: string) => html.includes('value="allow"') && !html.includes('name="step"') && !/name="onboarding|surprise/i.test(html);
  const fields = (html: string) => Object.fromEntries([...html.match(/<form[\s\S]*?<\/form>/)![0].matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  // Someone new, in a Dutch browser, who was never on /start: Allow, in English
  const c = new Browser(CHROME, ORIGIN, "nl");
  await openLink(c, await emailLink(c, "cato@example.com", "/account"));
  const html = await open(c);
  assert.ok(allows(html) && html.includes('<html lang="en">'), html.slice(html.indexOf("<main")));
  // A question's step sent with Allow's own fields: nothing but a Cancel
  const step = await c.post("/oauth/consent", { ...fields(html), page: "choose", step: "new" });
  assert.match(step.headers.get("location")!, /error=access_denied/);
  // An Allow page from before carried the answer: the connection is made, the answer isn't kept
  const done = await c.post("/oauth/consent", { ...fields(await open(c)), onboarding: "existing", onboarding_text: "Zeilschool in Sneek", decision: "allow" });
  assert.match(done.headers.get("location")!, /^http:\/\/localhost:3000\/cb\?code=/);
  assert.equal(onboardingOf("cato@example.com"), null);
  assert.ok(allows(await open(c)), "the same next time");
  // (the grant comes with the token: /start, before it, goes on to which AI)
  assert.equal((await c.go("/start")).path, "/start/ai");
  // Someone who had a company and someone on /start before: the same page
  const b = new Browser();
  await signIn(b, "cleo@example.com");
  assert.ok(allows(await open(b)));
});

// ---------- Inside an app's own browser ----------

const IOS_WV = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22F76";
const ANDROID_WV = "Mozilla/5.0 (Linux; Android 15; SM-S921B Build/AP3A.240905.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.34 Mobile Safari/537.36";
const IN_APPS: [ua: string, app: string][] = [
  [`${IOS_WV} Twitter for iPhone/11.20`, "x"],
  [`${ANDROID_WV} TwitterAndroid`, "x"],
  [`${IOS_WV} Instagram 410.0.0.28.71 (iPhone16,2; iOS 18_5; en_US; en; scale=3.00; 1290x2796; 829365402)`, "instagram"],
  [`${ANDROID_WV} Instagram 410.0.0.53.71 Android (35/15; 480dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945; en_US; 830240012)`, "instagram"],
  [`${IOS_WV} [FBAN/FBIOS;FBAV/530.0.0.41.106;FBBV/770521510;FBDV/iPhone16,2;FBMD/iPhone;FBSN/iOS;FBSV/18.5;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/80]`, "facebook"],
  [`${ANDROID_WV} [FB_IAB/FB4A;FBAV/530.0.0.48.74;]`, "facebook"],
  [`${IOS_WV} LinkedInApp/9.31.2170`, "linkedin"],
  [`${ANDROID_WV} LinkedInApp`, "linkedin"],
  [`${IOS_WV} musical_ly_41.2.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US ByteFullLocale/en`, "tiktok"],
  [`${ANDROID_WV} trill_410205 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/41.2.5 ByteLocale/en BytedanceWebview/d8a21c6`, "tiktok"],
  [`${IOS_WV} Barcelona 403.0.0.24.86 (iPhone16,2; iOS 18_5; en_US; en; scale=3.00; 1290x2796; 820468155) NW/3`, "threads"],
  [`${ANDROID_WV} Barcelona 403.0.0.30.79 Android (35/15; 480dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945; en_US; 820468193)`, "threads"],
  [`${IOS_WV} Snapchat/13.48.0.44 (like Safari/8621.2.5.10.8, panda)`, "snapchat"],
  [`${ANDROID_WV} Snapchat/13.48.0.44 (SM-S921B; Android 15#S921BXXS4AYC1#35; gzip; )`, "snapchat"],
  [IOS_WV, "app"],
  [ANDROID_WV, "app"]
];
const IG_IOS = IN_APPS[2][0];
const IG_ANDROID = IN_APPS[3][0];
const REAL: string[] = [
  IPHONE,
  ANDROID,
  CHROME,
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/400.0.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 15; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15"
];
const carryRows = () => Number(q(`SELECT COUNT(*) AS n FROM start_carry`)[0].n);
/** In an app's browser: the home page from a link, then the sign-in step of /start (its address, its page) */
async function inApp(ua: string) {
  const b = new Browser(ua);
  await b.get("/?utm_source=instagram&utm_campaign=bio");
  const at = await b.go("/sign-in?next=/start");
  return { b, ...at };
}

await test("an app's own browser, by its user agent: each app on iPhone and Android, X's newer iPhone app by t.co; Safari, Chrome and the others aren't", () => {
  const of = (ua: string, headers: Record<string, string> = {}) => new Request(ORIGIN + "/sign-in", { headers: { "user-agent": ua, ...headers } });
  assert.deepEqual(IN_APPS.map(([ua]) => deviceOf(of(ua))), IN_APPS.map(([, app]) => app));
  for (const [ua] of IN_APPS) assert.equal(classifyAgent(ua).agent, "human", ua);
  // X's iPhone app now says nothing of itself: its links come from t.co, kept in the first visit
  assert.equal(inAppOf(of(IOS_WV, { referer: "https://t.co/" })), "x");
  assert.equal(inAppOf(of(IOS_WV, { cookie: `op_src=${Buffer.from(JSON.stringify({ r: "t.co", p: "/" })).toString("base64url")}` })), "x");
  assert.equal(inAppOf(of(IPHONE, { referer: "https://t.co/" })), null, "Safari after a link from X is Safari");
  for (const ua of REAL) assert.equal(inAppOf(of(ua)), null, ua);
});

await test("inside an app: the sign-in step says how to open it in Safari, carries a code in its address and nothing else; no Google there", async () => {
  const before = carryRows();
  const { b, path, html, res } = await inApp(IG_IOS);
  assert.match(path, /^\/start\/open\/[A-Za-z0-9_-]{32}$/);
  assert.equal(carryRows(), before + 1);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-security-policy")!, /script-src 'nonce-/);
  assert.ok(html.includes("<h1>Open this in Safari</h1>") && html.includes("Google sign-in doesn't work inside Instagram.</p>"), html);
  assert.ok(html.includes("Tap <strong>•••</strong> at the top, then <strong>Open in Safari</strong>"));
  assert.ok(html.includes(`<code>https://openpolsia.com${path}</code>`) && html.includes("data-copy"));
  assert.ok(!html.includes('value="google"') && !html.includes('value="microsoft"') && !html.includes("intent://"));
  assert.ok(html.includes(`name="next" value="${path}"`) && html.includes('value="email"'));
  // Nothing of the source in any address, and none stored in the clear but in the row
  // (the random code left out: it can hold "bio" by chance)
  for (const x of b.seen) assert.ok(!/instagram|bio/i.test(decodeURIComponent(x).replace("utm_source=instagram&utm_campaign=bio", "").replace(/\/start\/open\/[A-Za-z0-9_-]{32}/g, "")), x);
  const row = q(`SELECT * FROM start_carry`).at(-1);
  assert.equal(JSON.parse(row.data).a, undefined, "no answer of the questions of before");
  assert.match(row.code_hash, /^[0-9a-f]{64}$/);
  assert.ok(!row.code_hash.includes(path.split("/").pop()));
  assert.ok(row.expires_at - Date.now() > (CARRY_MINUTES - 1) * 60_000 && row.expires_at - Date.now() <= CARRY_MINUTES * 60_000);
  // The app's browser only shows it, again and again
  for (let i = 0; i < 2; i++) assert.equal((await b.get(path)).status, 200);
  assert.equal(carryRows(), before + 1);
  // Android: Chrome by its intent link, back to this page where that isn't let through
  const a = await inApp(IG_ANDROID);
  const chrome = `intent://openpolsia.com${a.path}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent("https://openpolsia.com" + a.path)};end`;
  assert.ok(a.html.includes("<h1>Open this in Chrome</h1>") && a.html.includes(`href="${chrome}"`) && a.html.includes("<strong>⋮</strong>"), a.html);
  // In another language too
  const nl = new Browser(IG_IOS, ORIGIN, "nl");
  assert.ok((await nl.go("/sign-in?next=/start")).html.includes("Open dit in Safari"));
});

await test("opened in the phone's own browser: the sign-in page, the first visit kept; once; then signed in from Instagram's link", async () => {
  const { b, path } = await inApp(IG_IOS);
  const src = b.jar.get("op_src") ?? b.jar.get("__Host-op_src");
  assert.ok(src, [...b.jar.keys()].join());
  // A link preview uses nothing up
  assert.equal((await new Browser("facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)").get(path)).status, 303);
  const safari = new Browser(IPHONE);
  const there = await safari.go(path);
  assert.equal(there.path, "/sign-in?next=%2Fstart");
  assert.equal(safari.jar.get("op_src"), src, "the first visit, as this browser's");
  assert.ok(!safari.jar.has("__Host-op_start"));
  // Once: a second browser gets the start (its sign-in page), the app's browser the page without the code
  assert.equal((await new Browser(IPHONE).go(path)).path, "/sign-in?next=%2Fstart");
  const gone = (await b.go(path)).html;
  assert.ok(gone.includes("<code>https://openpolsia.com/start</code>"));
  // Signed in there: from Instagram's link
  assert.equal((await signIn(safari, "zoe@example.com")).path, "/start/ai");
  const s = q(`SELECT utm_source, utm_campaign, landing_path FROM signup_source WHERE user_id = ?`, userId("zoe@example.com"))[0];
  assert.deepEqual({ ...s }, { utm_source: "instagram", utm_campaign: "bio", landing_path: "/" });
});

await test("waiting list from inside Instagram: GO, then the sign-in step carries the address to the phone's own browser; signed in there, it is saved", async () => {
  const ig = new Browser(IG_IOS);
  await ig.get("/");
  const res = await go(ig, "instagram.com/wl_ivy");
  assert.equal(res.headers.get("location"), "/sign-in?next=%2Fwaitlist%2Fthanks");
  const step = await ig.go("/sign-in?next=%2Fwaitlist%2Fthanks");
  assert.match(step.path, /^\/start\/open\/[A-Za-z0-9_-]{32}$/);
  assert.ok(!ig.seen.some((x) => /wl_ivy/.test(decodeURIComponent(x))), "never in an address");
  const safari = new Browser(IPHONE);
  const there = await safari.get(step.path);
  assert.equal(there.headers.get("location"), "/sign-in?next=%2Fwaitlist%2Fthanks");
  assert.ok(safari.jar.has("__Host-op_waitlist"), "the address in the phone's own browser");
  const end = await openLink(safari, await emailLink(safari, "wl-ivy@example.com", "/waitlist/thanks"));
  assert.equal(end.path, "/waitlist/thanks");
  assert.deepEqual(JSON.parse(intro(userId("wl-ivy@example.com")).links), ["https://instagram.com/wl_ivy"]);
});

await test("the code: 30 minutes, then the start page; a first visit that browser had stays; someone else's code does nothing for a signed-in account", async () => {
  const { path } = await inApp(IG_IOS);
  main.prepare(`UPDATE start_carry SET expires_at = ?`).run(Date.now() - 1);
  assert.equal((await new Browser(IPHONE).go(path)).path, "/sign-in?next=%2Fstart");
  // The phone's browser has a first visit of its own: it stays (before the app's or after it)
  const safari = new Browser(IPHONE);
  await safari.get("/?utm_source=github");
  const own = safari.jar.get("op_src");
  await safari.go((await inApp(IG_IOS)).path);
  assert.equal(safari.jar.get("op_src"), own);
  const app = await inApp(IG_IOS);
  const later = new Browser(IPHONE);
  await later.get("/?utm_source=github");
  const its = later.jar.get("op_src");
  await later.go(app.path);
  assert.equal(later.jar.get("op_src"), its);
  // ... one without a time (made by hand, or very old) is replaced
  const bare = new Browser(IPHONE);
  bare.jar.set("op_src", Buffer.from(JSON.stringify({ us: "spoof" })).toString("base64url"));
  const third = await inApp(IG_IOS);
  await bare.go(third.path);
  assert.equal(bare.jar.get("op_src"), third.b.jar.get("op_src"));
  // Signed in, no company yet: someone else's code is only the way on
  const victim = new Browser(IPHONE);
  await signIn(victim, "val@example.com");
  const theirs = await inApp(IG_IOS);
  const at = await victim.go(theirs.path);
  assert.equal(at.path, "/start/ai");
  assert.equal(await pendingOnboarding(DB, userId("val@example.com")), null);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company" WHERE user_id = ?`, userId("val@example.com"))[0].n, 0);
});

await test("inside an app, the emailed link: asked there, opened in the phone's browser it signs in, with the first visit; limited the same; a wrong address back on the page", async () => {
  const { b, path } = await inApp(IG_IOS);
  const wrong = await b.post("/sign-in", { via: "email", email: "nope", next: path });
  assert.equal(wrong.headers.get("location"), `${path}?e=1`);
  assert.ok((await b.go(`${path}?e=1`)).html.includes(en.signIn.badEmail));
  const sent = await b.post("/sign-in", { via: "email", email: "gil@example.com", next: path });
  assert.equal(sent.status, 200);
  assert.ok((await sent.text()).includes(en.signIn.inAppSent));
  const link = mails.at(-1)!.text.match(/https:\/\/\S+\/sign-in\/link\S+/)![0];
  assert.ok(link.endsWith("&next=" + encodeURIComponent(path)), link);
  // The mail app opens the phone's browser: nothing of the app's browser there
  const safari = new Browser(IPHONE);
  const end = await openLink(safari, link);
  assert.equal(end.path, "/start/ai");
  const s = q(`SELECT utm_source, utm_campaign FROM signup_source WHERE user_id = ?`, userId("gil@example.com"))[0];
  assert.deepEqual({ ...s }, { utm_source: "instagram", utm_campaign: "bio" });
  // The sign-in emails' limits hold here too
  const was = env.SIGNIN_RATE;
  env.SIGNIN_RATE = { limit: async () => ({ success: false }) };
  try {
    const c = await inApp(IG_IOS);
    assert.equal((await c.b.post("/sign-in", { via: "email", email: "gil@example.com", next: c.path })).status, 429);
  } finally {
    env.SIGNIN_RATE = was;
  }
  // The answer is the same for an address with an account and one without
  const d = await inApp(IG_IOS);
  const a1 = await (await d.b.post("/sign-in", { via: "email", email: "gil@example.com", next: d.path })).text();
  const a2 = await (await d.b.post("/sign-in", { via: "email", email: "nobody-yet@example.com", next: d.path })).text();
  assert.equal(a1.replace("gil@example.com", "X"), a2.replace("nobody-yet@example.com", "X"));
});

await test("the codes: a few hundred an hour per IP, then the page for everyone; an AI app's OAuth keeps that page; where to go after only an emailed link's places", async () => {
  // An AI app signing in through OAuth in its own WebView: as before
  const oauth = new Browser(IN_APPS[15][0]);
  const before = carryRows();
  const o = await oauth.go("/sign-in?next=" + encodeURIComponent("/oauth/authorize?client_id=x&state=y"));
  assert.ok(o.path.startsWith("/sign-in?") && o.html.includes('value="google"'));
  assert.equal(carryRows(), before);
  // A long or odd address after: the dashboard
  const long = new Browser(IG_IOS);
  const l = await long.go("/sign-in?next=" + encodeURIComponent("/dashboard/c1?x=" + "y".repeat(600)));
  assert.match(l.path, /^\/start\/open\//);
  const data = JSON.parse(q(`SELECT data FROM start_carry`).at(-1).data);
  assert.equal(data.n, "/dashboard");
  // Past the hour's limit for this IP: the page for everyone, nothing stored
  const busy = new Browser(IG_IOS);
  const ip = createHash("sha256").update("carry-ip:" + busy.ip).digest("hex").slice(0, 32);
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(new Date().toISOString().slice(0, 10), `start_carry_ip:${ip}:${new Date().getUTCHours()}`, CARRY_PER_IP_HOUR);
  const n = carryRows();
  const b = await busy.go("/sign-in?next=/start");
  assert.ok(b.path === "/sign-in?next=/start" && b.html.includes('value="google"'));
  assert.equal(carryRows(), n);
  // Another IP still gets one
  assert.match((await new Browser(IG_IOS).go("/sign-in?next=/start")).path, /^\/start\/open\//);
});

await test("a ?ref= of a first visit goes into a sign-up's row only with the row it adds", async () => {
  main.prepare(`INSERT INTO signup_source (user_id, created_at, utm_source) VALUES ('ref-had', ?, 'github')`).run(new Date().toISOString());
  await recordSignupSource(DB, "ref-had", firstTouchHeader({ rf: "spoof", us: "x", t: new Date().toISOString() }));
  assert.deepEqual({ ...q(`SELECT utm_source, ref FROM signup_source WHERE user_id = 'ref-had'`)[0] }, { utm_source: "github", ref: null });
  await recordSignupSource(DB, "ref-new", firstTouchHeader({ rf: "bio", t: new Date().toISOString() }));
  assert.equal(q(`SELECT ref FROM signup_source WHERE user_id = 'ref-new'`)[0].ref, "bio");
});

await test("in a real browser nothing changes: the sign-in step with Google, nothing stored; the plain sign-in page in an app goes out the same way", async () => {
  const before = carryRows();
  for (const ua of REAL) {
    const b = new Browser(ua);
    const at = await b.go("/sign-in?next=/start");
    assert.equal(at.path, "/sign-in?next=/start", ua);
    assert.ok(at.html.includes('value="google"'), ua);
  }
  assert.equal(carryRows(), before);
  // Sign in from the landing page inside an app: the first visit and where to go
  const b = new Browser(IN_APPS[0][0]);
  await b.get("/?ref=x-bio");
  const at = await b.go("/sign-in?next=/dashboard");
  assert.match(at.path, /^\/start\/open\//);
  assert.ok(at.html.includes("inside X."));
  const real = new Browser(IPHONE);
  assert.equal((await real.followed(await real.get(at.path))).path, "/sign-in?next=%2Fdashboard");
});

await test("without its tables (the migration not applied yet) the flow still runs", async () => {
  main.exec("DROP TABLE start_flow; DROP TABLE start_count; DROP TABLE start_device; DROP TABLE start_carry");
  // Inside an app: the sign-in step for everyone, as before
  const app = new Browser(IG_IOS);
  const there = await app.go("/sign-in?next=/start");
  assert.ok(there.path === "/sign-in?next=/start" && there.html.includes('value="google"'));
  const b = new Browser();
  assert.equal((await b.get("/")).status, 200);
  assert.equal((await b.get("/start")).status, 302);
  assert.equal((await signIn(b, "raf@example.com")).path, "/start/ai");
  assert.equal((await b.followed(await b.post("/start/ai", { ai: "claude" }))).path, "/start/connect/claude");
  main.exec(MIGRATION);
  main.exec(DEVICES.replace(/ALTER TABLE[^;]*;/, ""));
  main.exec(CARRY);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
