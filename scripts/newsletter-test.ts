// Tests for the newsletter (src/capabilities/email/newsletter.ts, its tools
// in newsletter-tools.ts, handleSignup in app-runtime.ts, AppGateway and
// CompanyApps in apps.ts): the double opt-in (the form's newsletter box,
// the confirmation through app email, the confirm link's signature, expiry
// and idempotence), Turnstile, one-click unsubscribe, sendToList making
// only a card, the founder's approval sending to confirmed, not
// unsubscribed, not suppressed subscribers only, the daily caps and the
// pacing, the postal address, the breaker and the company's pause.
// A real worker app with the sign-up template runs (scripts/app-fakes.ts);
// D1 is Node's SQLite with the real migrations; Resend and Turnstile are a
// fake fetch.
// Run: node scripts/check.mjs newsletter
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppGateway } from "../src/capabilities/hosting/apps";
import { visitGate } from "../src/capabilities/hosting/app-serve";
import { SIGNUP_SETTINGS, SIGNUP_WORKER_TEMPLATE } from "../src/capabilities/hosting/signup-template";
import { APP_MAIL_LIMITS, tripBreaker, resetBreaker, eventTags } from "../src/capabilities/email/app-mail";
import { shortHash } from "../src/capabilities/email/mail";
import {
  LIST_API_HOST,
  NEWSLETTER_LIMITS,
  NEWSLETTER_SEND_ACTION,
  confirmUrl,
  listUnsubscribeUrl,
  handleListPage,
  markdownToHtml,
  postalAddressOf,
  renderNewsletter
} from "../src/capabilities/email/newsletter";
import { newsletterTools } from "../src/capabilities/email/newsletter-tools";
import { decideCard } from "../src/platform/cards";
import { cardView } from "../src/mcp/mcp-apps";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { MCP_TOOL_NAMES } from "../src/mcp/tools";
import { fakeCompany, hostControlOf } from "./app-fakes";
import { PROCESSORS, forgetSwitch } from "../src/platform/subprocessors";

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

function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())) } as unknown as D1Database;
}

function platformDb(createdAt: string) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, created_at TEXT, brand TEXT, description TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL);
    CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT, app_name TEXT, env TEXT, zone TEXT, active_at TEXT, verified_at TEXT, cf_id TEXT, status TEXT, ssl_status TEXT, updated_at TEXT, created_at TEXT, is_primary INTEGER, added_by TEXT);
    CREATE TABLE domain_wildcard (zone TEXT, company_id TEXT, verified_at TEXT, dns_ok_at TEXT, created_at TEXT);
  `);
  for (const m of ["0026_mail_domain.sql", "0064_mail_domains.sql", "0053_app_mail.sql", "0059_newsletter.sql"]) db.exec(readFileSync(join(ROOT, "migrations", m), "utf8"));
  db.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u1', 'founder@acme.example', 'Founder')`).run();
  db.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme Bookings', 'acme', ?)`).run(createdAt);
  return db;
}

// ---------- Resend, Turnstile and the sandbox's fetch ----------

const sent: { single: any[]; batches: { body: any[]; idem: string | null }[]; status: number } = { single: [], batches: [], status: 200 };
const turnstile: { calls: number; hostname: string } = { calls: 0, hostname: "acme.openpolsia.app" };
/** The gateway a sandbox's fetch to the list goes through (the fake loader has no globalOutbound) */
let sandboxGateway: AppGateway | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  if (u.hostname === LIST_API_HOST) {
    assert.ok(sandboxGateway, "a sandbox's list call goes through its gateway");
    return sandboxGateway!.fetch(req);
  }
  if (u.hostname === "challenges.cloudflare.com") {
    turnstile.calls++;
    const form = new URLSearchParams(await req.text());
    assert.equal(form.get("secret"), "ts_secret");
    return Response.json(form.get("response") === "good-token" ? { success: true, hostname: turnstile.hostname } : { success: false, "error-codes": ["invalid-input-response"] });
  }
  if (u.hostname === "api.resend.com") {
    const body = JSON.parse(await req.text());
    if (sent.status !== 200) return Response.json({ statusCode: sent.status, name: "x", message: "refused by resend" }, { status: sent.status });
    if (u.pathname === "/emails/batch") {
      // An address Resend refuses fails the whole (strict) batch
      if (body.some((e: any) => String(e.to[0]).startsWith("bad"))) return Response.json({ statusCode: 422, name: "validation_error", message: "Invalid `to` field." }, { status: 422 });
      sent.batches.push({ body, idem: req.headers.get("idempotency-key") });
      return Response.json({ data: body.map((_: unknown, i: number) => ({ id: `re_b${sent.batches.length}_${i}` })) });
    }
    sent.single.push(body);
    return Response.json({ id: `re_${sent.single.length}` });
  }
  return realFetch(input as any, init);
}) as typeof fetch;

APP_MAIL_LIMITS.perSecond = 100_000;

const DAY = 86400_000;

async function setup(opts: { paid?: boolean; young?: boolean; postal?: boolean } = {}) {
  sent.single.length = 0;
  sent.batches.length = 0;
  sent.status = 200;
  turnstile.calls = 0;
  const db = platformDb(new Date(Date.now() - (opts.young ? 2 : 60) * DAY).toISOString());
  if (opts.postal) db.prepare(`UPDATE company SET postal_address = 'Keizersgracht 1, 1015 CJ Amsterdam, NL' WHERE id = 'c1'`).run();
  const c = fakeCompany({ companyId: "c1", paid: opts.paid !== false });
  c.workerEnv.DB = fakeD1(db);
  c.workerEnv.RESEND_API_KEY = "re_platform_key";
  const copy = <T>(x: T): T => (x === undefined || x === null ? x : JSON.parse(JSON.stringify(x)));
  const list = c.apps.newsletter;
  // The company DO's RPC doors (CompanyDO.list*, appMail*), arguments copied as RPC does
  c.workerEnv.COMPANY_DO = {
    idFromName: (n: string) => n,
    get: (id: string) => {
      assert.equal(id, "c1", "the DO of its own company");
      return {
        ...hostControlOf(c.apps),
        listSubscribe: async (app: string, env: any, input: any) => copy(await list.subscribe(app, env, copy(input))),
        listConfirm: async (env: any, email: string, t: number) => copy(list.confirm(env, email, t)),
        listUnsubscribe: async (email: string) => copy(list.unsubscribe(email)),
        appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp),
        appMailEvent: async (ev: any) => copy(c.apps.appMailEvent(copy(ev)))
      };
    }
  };
  const gateway = (env: "preview" | "production") =>
    Object.assign(Object.create(AppGateway.prototype), { env: c.workerEnv, ctx: { props: { companyId: "c1", app: "site", tier: opts.paid === false ? "free" : "paid", env }, waitUntil() {} } }) as AppGateway;
  const tools = newsletterTools({ sql: c.sql, db: c.workerEnv.DB, companyId: "c1", companySlug: "acme", companyName: "Acme Bookings", resendApiKey: "", apps: c.apps, mcp: { grantId: "g", origin: "https://openpolsia.com" } } as any) as any;
  const tool = async (name: string, input: Record<string, unknown> = {}) => tools[name].execute(input, {} as any);
  const rows = (env = "production") => c.sql.exec("SELECT * FROM list_subscriber WHERE env = ? ORDER BY asked_at", env).toArray() as any[];
  const sender = { sql: c.sql, resendApiKey: "re_platform_key", companySlug: "acme", companyName: "Acme Bookings" };
  return { c, db, list, gateway, tool, rows, sender };
}

/** A sign-up form post to the live (or preview) app, as a visitor's browser sends it. */
async function signup(t: Awaited<ReturnType<typeof setup>>, fields: Record<string, string>, opts: { env?: "preview" | "production"; host?: string; ref?: string } = {}) {
  const env = opts.env || "production";
  const host = opts.host || (env === "production" ? "acme.openpolsia.app" : "site--acme.openpolsia.app");
  sandboxGateway = t.gateway(env);
  const res = await t.c.apps.serve(
    "site",
    env,
    new Request(`https://${host}/signup`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": `203.0.113.${Math.floor(Math.random() * 250)}`, referer: `https://${host}/${opts.ref ? `?ref=${opts.ref}` : ""}` },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual"
    })
  );
  await t.c.hosts.settle();
  return { status: res.response.status, text: await res.response.text() };
}

/** The website with the sign-up template, live; the list on (a postal address) unless postal: false. */
async function withSite(opts: { paid?: boolean; young?: boolean; postal?: boolean } = {}) {
  const t = await setup({ ...opts, postal: opts.postal ?? true });
  t.c.write("apps/site/index.js", SIGNUP_WORKER_TEMPLATE);
  t.c.write("apps/site/openpolsia.json", SIGNUP_SETTINGS);
  t.c.write("apps/site/index.html", "<h1>Acme</h1>");
  const out = await t.c.apps.deploy({ name: "site" }, "acme");
  assert.ok(!out.error, String(out.error));
  assert.ok(!t.c.apps.promote("site", "acme").error);
  return t;
}

const linkIn = (text: string) => (text.match(/https:\/\/openpolsia\.com\/list\/confirm\?[^\s]+/) || [""])[0];
const page = async (env: any, url: string, method = "GET", now?: number) => {
  const res = (await handleListPage(new Request(url, { method }), env, now))!;
  return { status: res.status, text: await res.text() };
};

/** Subscribers put in directly (as the confirm page leaves them; a pending
 *  one with its confirmation sent). */
function seed(t: Awaited<ReturnType<typeof setup>>, n: number, status = "confirmed", prefix = "sub") {
  for (let i = 0; i < n; i++) {
    const email = `${prefix}${i}@example.com`;
    t.c.sql.exec(
      "INSERT INTO list_subscriber (env, address, email, status, app, source, asked_at, confirm_sent_at, confirmed_at) VALUES ('production', ?, ?, ?, 'site', 'launch', ?, ?, ?)",
      email,
      email,
      status,
      Date.now() - 1000 - i,
      Date.now() - 900 - i,
      status === "confirmed" ? Date.now() - 500 - i : null
    );
  }
}

async function readyLetter(t: Awaited<ReturnType<typeof setup>>) {
  const d = await t.tool("draftNewsletter", { subject: "We launched", markdown: "# It's live\n\nSee [the site](https://acme.openpolsia.app/pricing).\n\n- one\n- two" });
  assert.ok(d.newsletter, JSON.stringify(d));
  const test = await t.tool("sendToList", { id: d.newsletter.id, test: true });
  assert.equal(test.tested, true, JSON.stringify(test));
  return d.newsletter.id as string;
}

// ---------- The sign-up recipe (signup-form.md) ----------

await test("the sign-up recipe runs without a card (16 Dec 2026): one row per address in its own signups table, the honeypot, a bad address, 5 a visitor a day; whoami and queryAppDb read that table", async () => {
  const t = await withSite({ paid: false, postal: false });
  try {
    (t.c.apps as any).paidCache = { value: false, at: Date.now() };
    const post = (fields: Record<string, string>, ip: string) => {
      sandboxGateway = t.gateway("production");
      return t.c.apps.serve("site", "production", new Request("https://acme.openpolsia.app/signup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip, referer: "https://acme.openpolsia.app/?ref=LinkedIn" }, body: new URLSearchParams(fields).toString() }));
    };
    const first = (await post({ email: "Ann@Example.com", name: "Ann" }, "198.51.100.1")).response;
    assert.equal(first.status, 200);
    assert.match(await first.text(), /<html lang="en">[\s\S]*Thanks! You're on the list\./);
    assert.equal((await post({ email: "ann@example.com" }, "198.51.100.1")).response.status, 200, "a repeat: thanked");
    assert.equal((await post({ email: "bot@example.com", _gotcha: "x" }, "198.51.100.2")).response.status, 200, "a bot: thanked");
    assert.equal((await post({ email: "not-an-address" }, "198.51.100.2")).response.status, 400);
    for (let i = 0; i < 3; i++) assert.equal((await post({ email: `v${i}@example.com` }, "198.51.100.1")).response.status, 200);
    assert.equal((await post({ email: "v9@example.com" }, "198.51.100.1")).response.status, 429, "the sixth from one visitor");
    const rows = (await t.c.apps.queryDb({ name: "site", env: "production", sql: "SELECT email, name, ref FROM signups ORDER BY id" })) as any;
    assert.equal(rows.paywall, undefined, JSON.stringify(rows).slice(0, 300));
    assert.deepEqual(rows.rows.map((r: any) => r.email), ["ann@example.com", "v0@example.com", "v1@example.com", "v2@example.com"]);
    assert.deepEqual([rows.rows[0].name, rows.rows[0].ref], ["Ann", "linkedin"]);
    assert.equal((await t.c.apps.signupSummary("site"))?.total, 4, "whoami counts the app's own table");
    // A static form deployed now: the nudge to this recipe
    t.c.write("apps/old/index.html", '<form method="post" action="/signup"><input name="email"></form>');
    const old = await t.c.apps.deploy({ name: "old" }, "acme");
    assert.match(String((old as any).signupForm || JSON.stringify(old)), /saves no form[\s\S]*signup-form\.md/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- The double opt-in ----------

await test("a ticked box: a pending subscriber with form, page, ?ref and the consent wording, and OpenPolsia's confirmation from the company address (no \"email\": true needed)", async () => {
  const t = await withSite();
  try {
    // (a visitor's own consent and form fields are no consent: the code's CONSENT is)
    const r = await signup(t, { email: "Ada@Example.com", newsletter: "yes", form: "forged-form", consent: "I agree to anything." }, { ref: "launch" });
    assert.equal(r.status, 200);
    assert.match(r.text, /Check your inbox and confirm your subscription \(the email may take a few minutes\)/);
    const [row] = t.rows();
    assert.equal(row.status, "pending");
    assert.equal(row.email, "ada@example.com");
    assert.equal(row.form, "signup");
    assert.equal(row.source, "launch");
    assert.equal(row.page, "/");
    assert.equal(row.consent, "Email me news now and then. Unsubscribe any time.");
    assert.ok(row.confirm_sent_at && row.asked_at, "when it was asked and the email sent");
    assert.ok(!("ip" in row), "no IP address stored");
    assert.equal(sent.single.length, 1, "one confirmation");
    const m = sent.single[0];
    assert.deepEqual(m.to, ["ada@example.com"]);
    assert.equal(m.subject, "Confirm your subscription to Acme Bookings");
    assert.match(m.from, /^"Acme Bookings" <acme@openpolsia\.app>$/);
    assert.match(m.html, />Confirm subscription<\/a>/, "the html has link text, not a raw URL");
    assert.ok(linkIn(m.text), "the confirm link");
    assert.equal(sent.batches.length, 0);
    // A box not ticked: no subscriber, no email
    const plain = await signup(t, { email: "bob@example.com" });
    assert.match(plain.text, /You're on the list/);
    assert.equal(t.rows().length, 1);
    assert.equal(sent.single.length, 1);
  } finally {
    t.c.cleanup();
  }
});

await test("the list is off until the company has a postal address: a ticked box is only kept with the sign-up (live forms from before don't start mailing)", async () => {
  const t = await withSite({ postal: false });
  try {
    const r = await signup(t, { email: "ada@example.com", newsletter: "yes" });
    assert.equal(r.status, 200);
    assert.match(r.text, /You're on the list/);
    assert.equal(t.rows().length, 0, "no subscriber");
    assert.equal(sent.single.length, 0, "no email");
    const o = await t.tool("listSubscribers");
    assert.equal(o.list.on, false);
    assert.match(o.note, /off until the company's postal address is set/);
    t.db.prepare(`UPDATE company SET postal_address = 'Keizersgracht 1, 1015 CJ Amsterdam, NL' WHERE id = 'c1'`).run();
    await t.list.facts(true);
    await signup(t, { email: "bo@example.com", newsletter: "yes" });
    assert.equal(t.rows().length, 1);
    assert.equal(sent.single.length, 1);
  } finally {
    t.c.cleanup();
  }
});

await test("confirm link: a button page (scanners only GET), signed, expires after 7 days, idempotent; a newer link replaces it", async () => {
  const t = await withSite();
  try {
    await signup(t, { email: "ada@example.com", newsletter: "on" });
    const link = linkIn(sent.single[0].text);
    const get = await page(t.c.workerEnv, link);
    assert.equal(get.status, 200);
    assert.match(get.text, /<form method="post"><button type="submit">Confirm<\/button>/);
    assert.equal(t.rows()[0].status, "pending", "GET confirms nothing");
    // Tampered: another address, another company, another signature
    const u = new URL(link);
    for (const [k, v] of [["a", Buffer.from("eve@example.com").toString("base64url")], ["c", "c2"], ["s", "x".repeat(32)], ["t", String(Number(u.searchParams.get("t")) + 1)], ["e", "t"]]) {
      const bad = new URL(link);
      bad.searchParams.set(k, v);
      assert.equal((await page(t.c.workerEnv, bad.toString(), "POST")).status, 400, `tampered ${k}`);
    }
    assert.equal(t.rows()[0].status, "pending");
    const late = await page(t.c.workerEnv, link, "POST", Date.now() + 8 * DAY);
    assert.equal(late.status, 410, "expired");
    const ok = await page(t.c.workerEnv, link, "POST");
    assert.equal(ok.status, 200);
    assert.match(ok.text, /ada@example\.com is on Acme Bookings's list/);
    assert.equal(t.rows()[0].status, "confirmed");
    assert.ok(t.rows()[0].confirmed_at);
    const again = await page(t.c.workerEnv, link, "POST");
    assert.equal(again.status, 200);
    assert.match(again.text, /it already was/);
    // A confirmed address signing up again: no new email, nothing said about it
    const repeat = await signup(t, { email: "ada@example.com", newsletter: "yes" });
    assert.match(repeat.text, /You're on the list/);
    assert.equal(sent.single.length, 1);
    // A newer request replaces the older link (after 24 hours a new email goes out)
    await signup(t, { email: "bo@example.com", newsletter: "yes" });
    const first = linkIn(sent.single[1].text);
    await signup(t, { email: "bo@example.com", newsletter: "yes" });
    assert.equal(sent.single.length, 2, "within 24 hours: no second confirmation");
    t.c.sql.exec("UPDATE list_subscriber SET confirm_sent_at = confirm_sent_at - ? WHERE address = 'bo@example.com'", 2 * DAY);
    await signup(t, { email: "bo@example.com", newsletter: "yes" });
    assert.equal(sent.single.length, 3);
    const old = await page(t.c.workerEnv, first, "POST");
    assert.equal(old.status, 400);
    assert.match(old.text, /newer confirmation email/);
    assert.equal((await page(t.c.workerEnv, linkIn(sent.single[2].text), "POST")).status, 200);
    // Directly, the DO's own expiry
    assert.match(String((t.list.confirm("production", "nobody@example.com", 1) as any).error), /isn't known/);
  } finally {
    t.c.cleanup();
  }
});

await test("preview: the confirmation goes to the address in the form (an example address: logged, not sent); preview subscribers are never on the list", async () => {
  const t = await withSite();
  try {
    t.c.write("apps/site/index.html", "<h1>Acme v2</h1>");
    assert.ok(!(await t.c.apps.deploy({ name: "site" }, "acme")).error);
    await signup(t, { email: "tester@example.com", newsletter: "yes" }, { env: "preview" });
    assert.equal(sent.single.length, 0, "an example address: logged, not sent");
    await signup(t, { email: "tester@acme-fans.com", newsletter: "yes" }, { env: "preview" });
    assert.equal(sent.single.length, 1);
    assert.deepEqual(sent.single[0].to, ["tester@acme-fans.com"]);
    assert.match(sent.single[0].subject, /^Confirm your subscription/);
    const link = linkIn(sent.single[0].text);
    assert.equal(new URL(link).searchParams.get("e"), "t");
    assert.equal((await page(t.c.workerEnv, link, "POST")).status, 200);
    assert.equal(t.rows("preview").find((x: any) => x.address === "tester@acme-fans.com").status, "confirmed");
    assert.equal(t.rows().length, 0, "nothing on the live list");
    const o = await t.tool("listSubscribers");
    assert.equal(o.list.confirmed, 0);
    assert.equal(o.previewTests, 2);
  } finally {
    t.c.cleanup();
  }
});

await test("confirmations under a limit wait and go from the alarm (honest message); a suppressed address never gets one; 30 an hour per company", async () => {
  const t = await withSite();
  try {
    t.c.apps.appMailSuppress("bounced@example.com", "bounced");
    assert.deepEqual(await t.list.subscribe("site", "production", { email: "bounced@example.com" }), { ok: true, status: "pending" });
    assert.equal(sent.single.length, 0, "a suppressed address gets no confirmation");
    assert.equal(t.rows()[0].tries, NEWSLETTER_LIMITS.confirmTries, "and none is tried again");
    // App email's own limit (6 a minute per company): the 7th waits for the alarm
    for (let i = 0; i < 6; i++) await t.list.subscribe("site", "production", { email: `p${i}@example.com` });
    assert.equal(sent.single.length, 6);
    const r = await signup(t, { email: "p6@example.com", newsletter: "yes" });
    assert.match(r.text, /may take a few minutes/, "the visitor is told it may take a few minutes");
    assert.equal(sent.single.length, 6, "not now");
    const now = Date.now();
    const at = t.list.nextAt(now)!;
    assert.ok(at > now && at <= now + NEWSLETTER_LIMITS.confirmRetryMs, "the alarm comes back for it");
    await t.list.tick(now);
    assert.equal(sent.single.length, 6, "not before its retry time");
    // A minute later app email has room again
    t.c.sql.exec("DELETE FROM app_mail_rcpt");
    await t.list.tick(now + NEWSLETTER_LIMITS.confirmRetryMs);
    assert.equal(sent.single.length, 7);
    assert.deepEqual(sent.single[6].to, ["p6@example.com"]);
    assert.ok(t.rows().find((x) => x.address === "p6@example.com").confirm_sent_at);
    assert.equal(t.list.nextAt(now + NEWSLETTER_LIMITS.confirmRetryMs), null, "nothing waits");
    // 30 confirmations in the last hour: the next one waits
    t.c.sql.exec("DELETE FROM app_mail_rcpt");
    for (let i = 7; i < NEWSLETTER_LIMITS.pendingPerHour; i++) {
      t.c.sql.exec("INSERT OR REPLACE INTO list_subscriber (env, address, email, status, app, asked_at, confirm_sent_at) VALUES ('production', ?, ?, 'pending', 'site', ?, ?)", `p${i}@example.com`, `p${i}@example.com`, Date.now(), Date.now());
    }
    await t.list.subscribe("site", "production", { email: "one-more@example.com" });
    assert.equal(sent.single.length, 7);
    const waiting = t.rows().find((x) => x.address === "one-more@example.com");
    assert.equal(waiting.status, "pending");
    assert.equal(waiting.confirm_sent_at, null);
    assert.equal(waiting.tries, 1);
  } finally {
    t.c.cleanup();
  }
});

await test("list bombing: at most 3 confirmations a day to one address across all companies; none in the week after it unsubscribed", async () => {
  const t = await withSite();
  try {
    // Two other companies already sent this address its 3 for today
    t.db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, 3)`).run(new Date().toISOString().slice(0, 10), `list_confirm:${await shortHash("victim@example.com")}`);
    await signup(t, { email: "Victim+x@example.com", newsletter: "yes" });
    assert.equal(sent.single.length, 0, "no fourth today");
    assert.equal(t.rows()[0].confirm_sent_at, null);
    // Unsubscribed: no confirmation for a week
    seed(t, 1, "confirmed", "left");
    t.list.unsubscribe("left0@example.com");
    await signup(t, { email: "left0@example.com", newsletter: "yes" });
    assert.equal(sent.single.length, 0);
    assert.equal(t.rows().find((x) => x.address === "left0@example.com").status, "unsubscribed");
    t.c.sql.exec("UPDATE list_subscriber SET unsubscribed_at = ? WHERE address = 'left0@example.com'", Date.now() - 8 * DAY);
    await signup(t, { email: "left0@example.com", newsletter: "yes" });
    assert.equal(sent.single.length, 1, "a week later they can sign up again");
    assert.equal(t.rows().find((x) => x.address === "left0@example.com").status, "pending");
  } finally {
    t.c.cleanup();
  }
});

// ---------- Turnstile ----------

await test("Turnstile with a card: keys on or off, no token is asked or checked (re-review of #704: handleSignup doesn't show the widget, so turning it on must not stop their confirmations); the sign-up is always saved", async () => {
  const t = await withSite();
  try {
    await signup(t, { email: "a@example.com", newsletter: "yes" });
    assert.equal(t.rows().length, 1);
    t.c.workerEnv.TURNSTILE_SITE_KEY = "0x4AAA_site";
    t.c.workerEnv.TURNSTILE_SECRET_KEY = "ts_secret";
    const missing = await signup(t, { email: "b@example.com", newsletter: "yes" });
    assert.equal(missing.status, 200);
    assert.match(missing.text, /Check your inbox/, "keys on: still confirmed");
    const own = await signup(t, { email: "e@example.com", newsletter: "yes", "cf-turnstile-response": "the-founders-own-token" });
    assert.match(own.text, /Check your inbox/);
    t.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, verified_at, cf_id, status, ssl_status) VALUES ('www.acme.example', 'c1', 'site', 'production', '2026-01-01', 'cf1', 'active', 'active')`).run();
    const custom = await signup(t, { email: "f@example.com", newsletter: "yes" }, { host: "www.acme.example" });
    assert.match(custom.text, /Check your inbox/);
    assert.equal(turnstile.calls, 0, "nothing sent to Cloudflare");
    assert.equal(t.rows().length, 4);
    const o = await t.tool("listSubscribers");
    assert.equal(o.turnstile.siteKey, "0x4AAA_site");
  } finally {
    t.c.cleanup();
  }
});

await test("verifyHuman: the app's own check of our Turnstile widget; a token is sent to Cloudflare once (subscribe on the same request uses the pass); a forged pass is refused; no check in the preview", async () => {
  // (without a card: the list asks for the check only there, re-review of #704)
  const t = await setup({ postal: true, paid: false });
  try {
    (t.c.apps as any).paidCache = { value: false, at: Date.now() };
    t.c.write(
      "apps/site/index.js",
      `import { DurableObject } from "cloudflare:workers";
import { verifyHuman, subscribe } from "./__openpolsia.js";
export class App extends DurableObject {
  async fetch(request) {
    const form = await request.formData();
    if (!(await verifyHuman(request, String(form.get("cf-turnstile-response") || ""), String(form.get("email"))))) return new Response("robot", { status: 400 });
    return new Response("ok " + (await subscribe(request, { email: String(form.get("email")), consent: "News now and then." })));
  }
}`
    );
    assert.ok(!(await t.c.apps.deploy({ name: "site" }, "acme")).error);
    assert.ok(!t.c.apps.promote("site", "acme").error);
    t.c.workerEnv.TURNSTILE_SITE_KEY = "0x4AAA_site";
    t.c.workerEnv.TURNSTILE_SECRET_KEY = "ts_secret";
    const none = await signup(t, { email: "a@example.com" });
    assert.equal(none.status, 400);
    assert.equal((await signup(t, { email: "a@example.com", "cf-turnstile-response": "forged" })).status, 400);
    const calls = turnstile.calls;
    const good = await signup(t, { email: "a@example.com", "cf-turnstile-response": "good-token" });
    assert.equal(good.text, "ok pending");
    assert.equal(turnstile.calls, calls + 1, "one check: subscribe used the pass");
    assert.equal(t.rows().length, 1);
    // A pass made up by an app is no pass
    const forged = await t.gateway("production").fetch(
      new Request(`https://${LIST_API_HOST}/subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "b@example.com", newsletter: true, host: "acme.openpolsia.app", pass: `${Date.now() + 60_000}.forged` }) })
    );
    assert.deepEqual(await forged.json(), { newsletter: "robot" });
    // A real pass: for its own address only, and once (review of #704)
    const gw = t.gateway("production");
    const list = (path: string, body: object) =>
      gw.fetch(new Request(`https://${LIST_API_HOST}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host: "acme.openpolsia.app", ...body }) })).then((r) => r.json() as Promise<any>);
    const v = await list("/verify", { token: "good-token", email: "d@example.com" });
    assert.equal(v.human, "ok");
    assert.ok(typeof v.pass === "string");
    assert.deepEqual(await list("/subscribe", { email: "other@example.com", newsletter: true, pass: v.pass }), { newsletter: "robot" }, "another address");
    assert.deepEqual(await list("/subscribe", { email: "d@example.com", newsletter: true, pass: v.pass }), { newsletter: "pending" });
    assert.deepEqual(await list("/subscribe", { email: "d@example.com", newsletter: true, pass: v.pass }), { newsletter: "robot" }, "used once");
    assert.equal((await list("/verify", { token: "good-token" })).pass, undefined, "no email: no pass");
    // verifyHuman never asks for the widget in the preview (testAppWrite)
    assert.match((await signup(t, { email: "c@example.com" }, { env: "preview" })).text, /^ok /);
  } finally {
    t.c.cleanup();
  }
});

// ---------- Review of #704: the list's host, the old table, the files ----------

await test("without a card a ticked box needs our Turnstile check, on the company's own address; while the widget has no keys: no-check (nothing sent, the sign-up saved, no word of a robot) and the nudge off every static form, a newsletter box too (it saves nothing since 24 Dec) (review and re-review of #704)", async () => {
  const t = await withSite({ paid: false });
  try {
    (t.c.apps as any).paidCache = { value: false, at: Date.now() };
    const gw = t.gateway("production");
    const list = (body: object) =>
      gw.fetch(new Request(`https://${LIST_API_HOST}/subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ newsletter: true, email: "victim@example.org", ...body }) })).then((r) => r.json() as Promise<any>);
    // No widget keys (prod today): nothing can pass the check, so nothing is sent, and the recipe says so plainly
    assert.deepEqual(await list({ host: "acme.openpolsia.app" }), { newsletter: "no-check" });
    assert.deepEqual(await list({ host: "example.com" }), { newsletter: "robot" }, "not its address: as before");
    const quiet = await signup(t, { email: "ann@example.com", newsletter: "yes" });
    assert.equal(quiet.status, 200);
    assert.match(quiet.text, /Thanks! You're on the list\./);
    assert.doesNotMatch(quiet.text, /robot/);
    assert.equal(((await t.c.apps.queryDb({ name: "site", env: "production", sql: "SELECT email FROM signups" })) as any).rows.length, 1, "the sign-up is saved");
    assert.equal(t.rows().length, 0);
    assert.equal(sent.single.length, 0, "nothing sent");
    // The nudge off the static /signup: for a form with a newsletter box too (a site served from files saves no form)
    const BOX = '<form method="post" action="/signup"><input name="email"><input type="checkbox" name="newsletter" value="yes"></form>';
    t.c.write("apps/boxed/index.html", BOX);
    assert.match(String((await t.c.apps.deploy({ name: "boxed" }, "acme") as any).signupForm), /saves no form/);
    t.c.write("apps/plain/index.html", '<form method="post" action="/signup"><input name="email"></form>');
    assert.match(String((await t.c.apps.deploy({ name: "plain" }, "acme") as any).signupForm), /saves no form/);
    t.c.workerEnv.TURNSTILE_SITE_KEY = "0x4AAA_site";
    t.c.workerEnv.TURNSTILE_SECRET_KEY = "ts_secret";
    // A host that is no address of ours (no widget there): no way around the check
    assert.deepEqual(await list({ host: "example.com" }), { newsletter: "robot" });
    assert.deepEqual(await list({ host: "example.com", token: "good-token" }), { newsletter: "robot" });
    // Another company's address, with a token solved there
    turnstile.hostname = "other.openpolsia.app";
    assert.deepEqual(await list({ host: "other.openpolsia.app", token: "good-token" }), { newsletter: "robot" });
    turnstile.hostname = "acme.openpolsia.app";
    // Its own address without a token, and its own domain (no widget there)
    assert.deepEqual(await list({ host: "acme.openpolsia.app" }), { newsletter: "robot" });
    t.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, verified_at, cf_id, status, ssl_status) VALUES ('www.acme.example', 'c1', 'site', 'production', '2026-01-01', 'cf1', 'active', 'active')`).run();
    assert.deepEqual(await list({ host: "www.acme.example" }), { newsletter: "robot" });
    assert.equal(t.rows().length, 0);
    assert.equal(sent.single.length, 0, "nothing sent");
    // Keys on: the same nudge
    t.c.write("apps/boxed/index.html", BOX + " ");
    assert.match(String((await t.c.apps.deploy({ name: "boxed" }, "acme") as any).signupForm), /saves no form/);
    // The recipe on its own address with a token that passes: the confirmation
    const ok = await signup(t, { email: "bob@example.com", newsletter: "yes", "cf-turnstile-response": "good-token" });
    assert.match(ok.text, /Check your inbox/);
    assert.equal(sent.single.length, 1);
    // A paid company's app can't name another company's own domain either
    t.db.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c2', 'u2', 'Other', 'other', '2026-01-01')`).run();
    t.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, verified_at, cf_id, status, ssl_status) VALUES ('shop.other.example', 'c2', 'site', 'production', '2026-01-01', 'cf2', 'active', 'active')`).run();
    const paid = (t.gateway as any)("production");
    paid.ctx.props.tier = "paid";
    const r = await paid.fetch(new Request(`https://${LIST_API_HOST}/subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ newsletter: true, email: "victim@example.org", host: "shop.other.example" }) }));
    assert.deepEqual(await r.json(), { newsletter: "robot" });
    assert.equal(sent.single.length, 1);
  } finally {
    t.c.cleanup();
  }
});

await test("a site that ran handleSignup before gets the recipe: handleSignup's signup_limit (day, hash, n) stays as it is, the recipe counts in signup_visits and keeps saving (review of #704)", async () => {
  const t = await setup({ postal: false });
  try {
    t.c.write("apps/site/index.html", "<h1>Acme</h1>");
    t.c.write(
      "apps/site/index.js",
      `import { DurableObject } from "cloudflare:workers";
import { handleSignup, serveFiles } from "./__openpolsia.js";
export class App extends DurableObject {
  async fetch(request) {
    if (request.method === "POST") return handleSignup(request, this.ctx.storage.sql);
    return serveFiles(request);
  }
}`
    );
    assert.ok(!(await t.c.apps.deploy({ name: "site" }, "acme")).error);
    assert.ok(!t.c.apps.promote("site", "acme").error);
    assert.ok((await signup(t, { email: "old@example.com" })).status < 400);
    const tables = async () => ((await t.c.apps.queryDb({ name: "site", env: "production", sql: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name" })) as any).rows.map((r: any) => r.name);
    assert.ok((await tables()).includes("signup_limit"), "the old helper's table");
    t.c.write("apps/site/index.js", SIGNUP_WORKER_TEMPLATE);
    t.c.write("apps/site/openpolsia.json", SIGNUP_SETTINGS);
    assert.ok(!(await t.c.apps.deploy({ name: "site" }, "acme")).error);
    assert.ok(!t.c.apps.promote("site", "acme").error);
    const r = await signup(t, { email: "new@example.com" });
    assert.equal(r.status, 200, r.text);
    assert.match(r.text, /You're on the list/);
    const rows = (await t.c.apps.queryDb({ name: "site", env: "production", sql: "SELECT email FROM signups ORDER BY id" })) as any;
    assert.deepEqual(rows.rows.map((x: any) => x.email), ["old@example.com", "new@example.com"]);
    assert.ok((await tables()).includes("signup_visits"));
    // Its hash is salted: the same IP address on another site hashes otherwise
    const visit = (await t.c.apps.queryDb({ name: "site", env: "production", sql: "SELECT visitor FROM signup_visits" })) as any;
    assert.match(visit.rows[0].visitor, /^[0-9a-f]{64}$/);
  } finally {
    t.c.cleanup();
  }
});

await test("the recipe: a malformed Referer is no error (no ?ref); the pages are files served before the code and never count toward the daily limit, only the form's post does (review of #704)", async () => {
  const t = await withSite({ paid: false, postal: false });
  try {
    (t.c.apps as any).paidCache = { value: false, at: Date.now() };
    sandboxGateway = t.gateway("production");
    const res = await t.c.apps.serve(
      "site",
      "production",
      new Request("https://acme.openpolsia.app/signup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", referer: "::not a url::" }, body: "email=ref%40example.com" })
    );
    assert.equal(res.response.status, 200);
    const row = ((await t.c.apps.queryDb({ name: "site", env: "production", sql: "SELECT ref FROM signups" })) as any).rows[0];
    assert.equal(row.ref, null);
    t.c.write("apps/site/style.css", "h1{color:red}");
    assert.ok(!(await t.c.apps.deploy({ name: "site" }, "acme")).error);
    assert.ok(!t.c.apps.promote("site", "acme").error);
    const rec = await (t.c.apps as any).record("site", "production");
    const gate = (path: string, method = "GET") => visitGate(rec, { url: new URL("https://acme.openpolsia.app" + path), method, via: "subdomain" });
    assert.deepEqual(gate("/"), { counted: false, shared: false });
    assert.deepEqual(gate("/style.css"), { counted: false, shared: false });
    assert.deepEqual(gate("/signup", "POST"), { counted: true, shared: true });
    // A path the folder hasn't: the code runs, for this company only (re-review of #704)
    assert.deepEqual(gate("/wp-login.php"), { counted: true, shared: false });
    const page = await t.c.apps.serve("site", "production", new Request("https://acme.openpolsia.app/"));
    assert.match(await page.response.text(), /<h1>Acme<\/h1>/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- Unsubscribe ----------

await test("unsubscribe: one-click POST (List-Unsubscribe-Post) and the page's button; signed; GET changes nothing", async () => {
  const t = await setup();
  try {
    seed(t, 2);
    const url = await listUnsubscribeUrl("test-auth-secret", "https://openpolsia.com", "c1", "sub0@example.com");
    const bad = new URL(url);
    bad.searchParams.set("a", Buffer.from("sub1@example.com").toString("base64url"));
    assert.equal((await page(t.c.workerEnv, bad.toString(), "POST")).status, 400);
    const get = await page(t.c.workerEnv, url);
    assert.match(get.text, /<button type="submit">Unsubscribe<\/button>/);
    assert.equal(t.rows()[0].status, "confirmed");
    const post = await page(t.c.workerEnv, url, "POST");
    assert.equal(post.status, 200);
    assert.match(post.text, /won't get Acme Bookings's newsletter again/);
    const s = t.rows().find((r) => r.address === "sub0@example.com");
    assert.equal(s.status, "unsubscribed");
    assert.equal(t.rows().find((r) => r.address === "sub1@example.com").status, "confirmed");
    // Its old confirm link doesn't put it back
    const old = await confirmUrl("test-auth-secret", "https://openpolsia.com", "c1", "production", "sub0@example.com", s.asked_at);
    const back = await page(t.c.workerEnv, old, "POST");
    assert.equal(back.status, 400);
    assert.match(back.text, /unsubscribed after this link/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- Drafts, the test, the card ----------

await test("tools: in the MCP list with titles; descriptions say no imported lists; listSubscribers wraps addresses as untrusted", async () => {
  for (const n of ["listSubscribers", "draftNewsletter", "sendToList"]) {
    assert.ok(MCP_TOOL_NAMES.includes(n as any), n);
    assert.ok(TOOL_META[n], n);
  }
  assert.equal(TOOL_META.sendToList.annotations.destructiveHint, true);
  assert.equal(TOOL_META.listSubscribers.annotations.readOnlyHint, true);
  const t = await setup();
  try {
    const tools = newsletterTools({ apps: t.c.apps } as any) as any;
    for (const n of Object.keys(tools)) {
      assert.match(tools[n].description, /no imported lists/, n);
      assert.ok(tools[n].description.length < 400, `${n}: a short description`);
      assert.doesNotMatch(tools[n].description, /firmkit|openpolsia/i, `${n}: the same on both brands`);
    }
    seed(t, 2);
    t.c.sql.exec("INSERT INTO list_subscriber (env, address, email, status, app, asked_at) VALUES ('production', 'x@example.com', 'x@example.com', 'pending', 'site', 1)");
    const o = await t.tool("listSubscribers");
    assert.deepEqual(o.list, { on: false, confirmed: 2, pending: 1, unsubscribed: 0, suppressed: 0, sendable: 2 });
    assert.deepEqual(o.bySource[0], { source: "launch", confirmed: 2, pending: 0, unsubscribed: 0 });
    assert.match(o.recent, /^<<<UNTRUSTED INPUT/);
    assert.equal(o.turnstile, null);
    assert.equal(o.postalAddress, null);
    assert.match(o.note, /updateCompany postalAddress/);
  } finally {
    t.c.cleanup();
  }
});

await test("draftNewsletter: Markdown only (no html can hide the footer); no placeholders; the whole email under 90 KB (Gmail clips); changing a draft undoes its test", async () => {
  const t = await setup({ postal: true });
  try {
    assert.ok(!("html" in (newsletterTools({} as any).draftNewsletter as any).inputSchema.shape), "no html input");
    assert.match((await t.tool("draftNewsletter", { subject: "Hi", markdown: "" })).error, /markdown is required/);
    assert.match((await t.tool("draftNewsletter", { subject: "Hi", markdown: "**b** ".repeat(9000) })).error, /clipped/, "small Markdown, big html");
    const hidden = await t.tool("draftNewsletter", { subject: "Hi", markdown: '<style>.f{display:none}</style><!-- <div style="display:none"> -->Hi' });
    assert.ok(hidden.newsletter);
    const r = renderNewsletter(t.list.get(hidden.newsletter.id)!, { name: "A", postal: "Main St 1, Town", site: "acme", siteHost: "acme.openpolsia.app" }, "https://openpolsia.com/list/unsubscribe?x");
    assert.doesNotMatch(r.html, /<style>|<!--|<div style="display:none">/, "the author's html is text");
    assert.match(r.html, />Unsubscribe<\/a>/);
    assert.match((await t.tool("draftNewsletter", { subject: "Hi\nBcc: x", markdown: "a" })).error, /one line/);
    assert.match((await t.tool("draftNewsletter", { subject: "Hi {{first_name}}", markdown: "a" })).error, /placeholders/);
    assert.match((await t.tool("draftNewsletter", { subject: "Hi", markdown: "x".repeat(NEWSLETTER_LIMITS.bodyBytes + 1) })).error, /at most/);
    seed(t, 1);
    const id = await readyLetter(t);
    assert.equal(t.list.get(id)!.test_hash, t.list.get(id)!.hash);
    const changed = await t.tool("draftNewsletter", { id, subject: "We launched!", markdown: "New text" });
    assert.equal(changed.newsletter.id, id);
    assert.match((await t.tool("sendToList", { id })).error, /Send a test to the founder first/);
  } finally {
    t.c.cleanup();
  }
});

await test("sender address: no test and no card without the company's postal address; updateCompany's check", async () => {
  const t = await setup();
  try {
    seed(t, 1);
    const d = await t.tool("draftNewsletter", { subject: "Hello", markdown: "Hi" });
    assert.match((await t.tool("sendToList", { id: d.newsletter.id, test: true })).error, /postal address/);
    assert.equal(sent.single.length, 0);
    t.db.prepare(`UPDATE company SET postal_address = 'Main St 1, 12345 Springfield, US' WHERE id = 'c1'`).run();
    assert.equal((await t.tool("sendToList", { id: d.newsletter.id, test: true })).tested, true);
    t.db.prepare(`UPDATE company SET postal_address = NULL WHERE id = 'c1'`).run();
    assert.match((await t.tool("sendToList", { id: d.newsletter.id })).error, /postal address/);
    assert.ok("error" in postalAddressOf("nowhere"));
    assert.ok("error" in postalAddressOf("Street 1\u0007, City"));
    assert.deepEqual(postalAddressOf("Keizersgracht 1\n1015 CJ Amsterdam\nNetherlands"), { address: "Keizersgracht 1, 1015 CJ Amsterdam, Netherlands" });
  } finally {
    t.c.cleanup();
  }
});

await test("the test: only to the founder, [Test] subject, the footer with the postal address and Unsubscribe as link text, ?ref=newsletter", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 3);
    await readyLetter(t);
    assert.equal(sent.single.length, 1);
    assert.equal(sent.batches.length, 0, "nothing to the list");
    const m = sent.single[0];
    assert.deepEqual(m.to, ["founder@acme.example"]);
    assert.equal(m.subject, "[Test] We launched");
    assert.match(m.html, /Keizersgracht 1, 1015 CJ Amsterdam, NL/);
    assert.match(m.html, /<a href="https:\/\/openpolsia\.com\/list\/unsubscribe\?[^"]+" style="color:#666">Unsubscribe<\/a>/);
    assert.match(m.html, /href="https:\/\/acme\.openpolsia\.app\/pricing\?ref=newsletter"/);
    assert.match(m.html, /<h1>It&#39;s live<\/h1>|<h1>It's live<\/h1>/);
    assert.match(m.text, /Unsubscribe: https:\/\/openpolsia\.com\/list\/unsubscribe\?/);
    assert.equal(m.tags.find((x: any) => x.name === "op_env").value, "preview", "a test never counts as live mail");
  } finally {
    t.c.cleanup();
  }
});

await test("sendToList: only a card (kind newsletter: subject, count, preview); nothing sent; one at a time; the AI can't approve it", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 3);
    const id = await readyLetter(t);
    const before = sent.single.length;
    const out = await t.tool("sendToList", { id });
    assert.equal(out.waiting, true, JSON.stringify(out));
    assert.equal(out.recipients, 3);
    assert.equal(sent.single.length, before, "no email");
    assert.equal(sent.batches.length, 0, "no batch");
    const card = t.c.sql.exec("SELECT * FROM card WHERE id = ?", out.card).toArray()[0] as any;
    assert.equal(card.kind, "newsletter");
    const p = JSON.parse(card.payload);
    assert.equal(p._action, NEWSLETTER_SEND_ACTION);
    assert.equal(p.subject, "We launched");
    assert.equal(p.recipients, 3);
    assert.match(p.preview, /It's live/);
    const view = cardView({ ...card, payload: p, origin: card.origin } as any);
    assert.equal(view.tag, "Newsletter");
    assert.equal(view.approve.label, "Send");
    assert.equal(view.text, null, "not editable");
    assert.deepEqual(view.details, [["Subject", "We launched"], ["To", "3 subscribers"]]);
    assert.match(String(view.preview), /It's live/);
    assert.match((await t.tool("sendToList", { id })).error, /already waits/);
    assert.match((await t.tool("draftNewsletter", { id, subject: "x", markdown: "y" })).error, /reject it first/);
    // proposeCard can't make one
    const { createCard } = await import("../src/platform/cards");
    assert.ok("error" in createCard(t.c.sql, "acme", { kind: "newsletter", title: "x", payload: {} }));
    // The AI (no founder actions): refused
    assert.match(String(((await decideCard(t.sender, out.card, "approve")) as any).error), /Only the founder/);
    assert.equal(t.list.get(id)!.status, "waiting");
    // Rejected: back to a draft
    await decideCard(t.sender, out.card, "reject", undefined, undefined, t.c.apps.cardActions());
    assert.equal(t.list.get(id)!.status, "draft");
  } finally {
    t.c.cleanup();
  }
});

// ---------- Sending ----------

async function approved(t: Awaited<ReturnType<typeof setup>>, id?: string) {
  id = id || (await readyLetter(t));
  const out = await t.tool("sendToList", { id });
  assert.ok(out.card, JSON.stringify(out));
  const done = (await decideCard(t.sender, out.card, "approve", undefined, undefined, t.c.apps.cardActions())) as any;
  assert.ok(!done.error, done.error);
  return { id, card: done.card, out };
}

/** The alarm, again and again at each due time, until the send is done or stopped. */
async function drain(t: Awaited<ReturnType<typeof setup>>, id: string, from = Date.now()) {
  let now = from;
  for (let i = 0; i < 60 && t.list.get(id)!.status === "sending"; i++) {
    await t.list.tick(now);
    now = Math.max(now + 1, Number(t.list.get(id)!.next_at || now + 1));
  }
  return now;
}
const emailsSent = () => sent.batches.reduce((n, b) => n + b.body.length, 0);
const WAIT = NEWSLETTER_LIMITS.sliceWaitMs;

await test("approve: at most the card's count of confirmed, not unsubscribed, not suppressed subscribers; one-click headers and footer per recipient; billed and counted", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 3);
    seed(t, 1, "pending", "pend");
    seed(t, 1, "unsubscribed", "gone");
    t.c.apps.appMailSuppress("sub2@example.com", "bounced");
    const id = await readyLetter(t);
    const asked = await t.tool("sendToList", { id });
    assert.equal(asked.recipients, 2);
    // Someone confirms after the card was made: not in this send
    seed(t, 1, "confirmed", "late");
    t.c.sql.exec("UPDATE list_subscriber SET confirmed_at = ? WHERE address = 'late0@example.com'", Date.now() + 1000);
    const card = ((await decideCard(t.sender, asked.card, "approve", undefined, undefined, t.c.apps.cardActions())) as any).card;
    assert.match(card.result, /Sending to 2 subscribers, 100 a minute: first 1, the rest 30 minutes later/);
    assert.match(card.result, /1 more wait for the next approved send/);
    assert.equal(t.list.get(id)!.status, "sending");
    assert.equal(sent.batches.length, 0, "the alarm sends, not the approval");
    await drain(t, id);
    assert.equal(sent.batches.length, 2, "the slice, then the rest");
    const batch = sent.batches.flatMap((b) => b.body);
    assert.deepEqual(batch.map((e: any) => e.to[0]).sort(), ["sub0@example.com", "sub1@example.com"]);
    for (const e of batch) {
      assert.match(e.headers["List-Unsubscribe"], /^<https:\/\/openpolsia\.com\/list\/unsubscribe\?c=c1&a=[^>]+>$/);
      assert.equal(e.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
      assert.ok(e.html.includes(e.headers["List-Unsubscribe"].slice(1, -1).replace(/&/g, "&amp;")), "the footer's link is the recipient's own");
      assert.match(e.from, /^"Acme Bookings" <acme@openpolsia\.app>$/);
      assert.equal(e.tags.find((x: any) => x.name === "op_app").value, "newsletter");
      assert.equal(e.tags.find((x: any) => x.name === "op_env").value, "production");
    }
    assert.ok(sent.batches[0].idem?.startsWith(`nl-c1-${id}-`));
    assert.equal(t.list.get(id)!.status, "sent");
    const billed = t.c.sql.exec("SELECT amount FROM usage_month WHERE app = 'newsletter' AND metric = 'emails'").toArray()[0] as any;
    assert.equal(billed.amount, 3, "two sent and the test");
    const stat = t.db.prepare("SELECT SUM(sent) AS sent FROM app_mail_stat WHERE scope = 'apps'").get() as any; // a row per day: the rest goes 30 minutes later, maybe after midnight
    assert.equal(stat.sent, 2, "live app email's count (the breaker's)");
    // The one who confirmed later: a card for them; once they have it, nobody is left
    const rest = await t.tool("sendToList", { id });
    assert.equal(rest.recipients, 1);
    assert.ok(!((await decideCard(t.sender, rest.card, "approve", undefined, undefined, t.c.apps.cardActions())) as any).error);
    await drain(t, id);
    assert.match((await t.tool("sendToList", { id })).error, /sent to everyone/);
  } finally {
    t.c.cleanup();
  }
});

await test("the first slice: 10% (at least 1, at most 200) first; nothing more within 30 minutes; a clean slice lets the rest go", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 50);
    const { id, out } = await approved(t);
    assert.equal(out.firstSlice, 5);
    assert.match(out.note, /Then 5 first, and the rest 30 minutes later/);
    const now = Date.now();
    await t.list.tick(now);
    assert.equal(emailsSent(), 5);
    assert.equal(t.list.nextAt(), now + WAIT);
    assert.match(String(t.list.get(id)!.note), /First 5 sent; the other 45 go at \d\d:\d\d UTC if they don't bounce or complain/);
    // One bounce and one complaint in the slice: under the minimum counts
    const [r, q] = t.c.sql.exec("SELECT resend_id, email FROM newsletter_send WHERE status = 'sent' LIMIT 2").toArray() as any[];
    t.c.apps.appMailEvent({ type: "bounced", bounceType: "Permanent", resendId: r.resend_id, app: "newsletter", env: "production", to: r.email, at: Date.now(), newsletter: true });
    t.c.apps.appMailEvent({ type: "complained", resendId: q.resend_id, app: "newsletter", env: "production", to: q.email, at: Date.now(), newsletter: true });
    await t.list.tick(now + WAIT - 60_000);
    assert.equal(emailsSent(), 5, "not within the window");
    await t.list.tick(now + WAIT);
    assert.equal(emailsSent(), 50, "the rest went");
    assert.equal(t.list.get(id)!.status, "sent");
    assert.equal(t.c.apps.mail.paused(), null, "a newsletter's bounce and complaint don't count toward app email's pause");
  } finally {
    t.c.cleanup();
  }
  // At most 200 (a company that sent a newsletter before: no first-send cap); one recipient: no wait
  const big = await setup({ postal: true });
  try {
    big.c.sql.exec("INSERT INTO newsletter (id, subject, format, body, hash, status, created_at, updated_at, completed_at) VALUES ('old', 'Before', 'markdown', 'x', 'h', 'sent', 1, 1, 1)");
    seed(big, 2500);
    const id = await readyLetter(big);
    const out = await big.tool("sendToList", { id });
    assert.equal(out.recipients, 2500);
    assert.equal(out.firstSlice, 200);
    assert.equal(out.later, undefined, "no cap");
  } finally {
    big.c.cleanup();
  }
  const one = await setup({ postal: true });
  try {
    seed(one, 1);
    const { id, out } = await approved(one);
    assert.equal(out.firstSlice, undefined);
    await one.list.tick();
    assert.equal(one.list.get(id)!.status, "sent");
  } finally {
    one.c.cleanup();
  }
});

await test("rates, not counts: a slice over 5% bounces (at least 3) or 0.1% complaints (at least 2) stops the send with a card; app email pauses only when really bad", async () => {
  const bounce = (t: Awaited<ReturnType<typeof setup>>, n: number, type: "bounced" | "complained" = "bounced") => {
    const rows = t.c.sql.exec("SELECT resend_id, email FROM newsletter_send WHERE status = 'sent' LIMIT ?", n).toArray() as any[];
    for (const r of rows) {
      t.c.apps.appMailEvent({ type, ...(type === "bounced" ? { bounceType: "Permanent" } : {}), resendId: r.resend_id, app: "newsletter", env: "production", to: r.email, at: Date.now(), newsletter: true });
    }
  };
  const t = await setup({ postal: true });
  try {
    seed(t, 500);
    const { id, out } = await approved(t);
    assert.equal(out.firstSlice, 50);
    const now = Date.now();
    await t.list.tick(now);
    assert.equal(emailsSent(), 50);
    // 2 of 50 (4%): normal for a list, the send goes on
    bounce(t, 2);
    assert.equal(t.list.sendReason(id, 0), null);
    // A third (6%): over the limit
    t.c.sql.exec("UPDATE newsletter_send SET status = 'sent' WHERE status = 'bounced'");
    bounce(t, 3);
    assert.match(String(t.list.sendReason(id, 0)?.reason), /3 of 50 \(6\.0%\) bounced \(the limit is 5%\)/);
    assert.equal(t.c.apps.mail.paused(), null, "the apps' email keeps going");
    await t.list.tick(now + WAIT);
    assert.equal(emailsSent(), 50, "the rest didn't go");
    const n = t.list.get(id)!;
    assert.equal(n.status, "stopped");
    assert.match(String(n.note), /Stopped after 50 of this send: 3 of 50 \(6\.0%\) bounced/);
    const card = t.c.sql.exec("SELECT * FROM card WHERE kind = 'other' AND title LIKE 'Newsletter stopped%'").toArray()[0] as any;
    assert.ok(card, "a card for the founder");
    assert.equal(card.title, "Newsletter stopped: We launched");
    assert.match(card.body, /went to 50 subscribers only: 3 of 50 \(6\.0%\) bounced/);
    assert.doesNotMatch(card.body, /paused too/);
    assert.equal(t.list.nextAt(), null);
    // Complaints: 2 of 50
    t.c.sql.exec("UPDATE newsletter_send SET status = 'sent' WHERE status = 'bounced'");
    t.c.sql.exec("UPDATE newsletter_send SET status = 'complained' WHERE rowid IN (SELECT rowid FROM newsletter_send WHERE status = 'sent' LIMIT 2)");
    assert.match(String(t.list.sendReason(id, 0)?.reason), /2 of 50 \(4\.0%\) marked it as spam/);
  } finally {
    t.c.cleanup();
  }
  // Really bad (20 bounces, 40%): the apps' email pauses too
  const s = await setup({ postal: true });
  try {
    seed(s, 500);
    const { id } = await approved(s);
    const now = Date.now();
    await s.list.tick(now);
    bounce(s, 20);
    assert.equal(s.list.sendReason(id, 0)?.severe, true);
    await s.list.tick(now + WAIT);
    assert.equal(s.list.get(id)!.status, "stopped");
    assert.match(String(s.c.apps.mail.paused()?.reason), /a newsletter's 20 of 50/);
    const card = s.c.sql.exec("SELECT body FROM card WHERE title LIKE 'Newsletter stopped%'").toArray()[0] as any;
    assert.match(card.body, /Your apps' email is paused too/);
  } finally {
    s.c.cleanup();
  }
  // Checked before every batch, not only after the slice
  const b = await setup({ postal: true });
  try {
    b.c.sql.exec("INSERT INTO newsletter (id, subject, format, body, hash, status, created_at, updated_at, completed_at) VALUES ('old', 'Before', 'markdown', 'x', 'h', 'sent', 1, 1, 1)");
    seed(b, 2000);
    const { id } = await approved(b);
    let now = Date.now();
    await b.list.tick(now);
    await b.list.tick((now += NEWSLETTER_LIMITS.tickMs));
    assert.equal(emailsSent(), 200, "the slice (200: two batches of 100)");
    await b.list.tick((now += WAIT));
    await b.list.tick((now += NEWSLETTER_LIMITS.tickMs));
    assert.equal(emailsSent(), 400, "then two more batches");
    // 1 complaint in 400: under the minimum; 2: over 0.1% (0.5%)
    bounce(b, 1, "complained");
    await b.list.tick((now += NEWSLETTER_LIMITS.tickMs));
    assert.equal(emailsSent(), 500);
    bounce(b, 2, "complained");
    await b.list.tick((now += NEWSLETTER_LIMITS.tickMs));
    assert.equal(emailsSent(), 500);
    assert.equal(b.list.get(id)!.status, "stopped");
  } finally {
    b.c.cleanup();
  }
});

await test("a company's first newsletter goes to at most 500; the card and the tool say the rest wait; the next approved send reaches them", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 600);
    const id = await readyLetter(t);
    const out = await t.tool("sendToList", { id });
    assert.equal(out.recipients, 500);
    assert.equal(out.later, 100);
    assert.match(out.laterNote, /first newsletter goes to at most 500\. The other 100 wait/);
    const card = t.c.sql.exec("SELECT * FROM card WHERE id = ?", out.card).toArray()[0] as any;
    assert.match(card.body, /A first newsletter goes to at most 500: the other 100 wait for the next approved send/);
    const p = JSON.parse(card.payload);
    assert.equal(p.recipients, 500);
    assert.equal(p.later, 100);
    const view = cardView({ ...card, payload: p } as any);
    assert.deepEqual(view.details[1], ["To", "500 subscribers (100 more wait for the next send: a first newsletter goes to at most 500)"]);
    const done = (await decideCard(t.sender, out.card, "approve", undefined, undefined, t.c.apps.cardActions())) as any;
    assert.match(done.card.result, /100 more wait for the next approved send/);
    await drain(t, id);
    assert.equal(emailsSent(), 500);
    assert.equal(t.list.get(id)!.status, "sent");
    // The next approved send: the other 100 (no cap now)
    const rest = await approved(t, id);
    assert.equal(rest.out.recipients, 100);
    assert.equal(rest.out.later, undefined);
    await drain(t, id);
    const all = new Set(sent.batches.flatMap((b) => b.body.map((e: any) => e.to[0])));
    assert.equal(all.size, 600, "everyone once");
    assert.equal(emailsSent(), 600);
  } finally {
    t.c.cleanup();
  }
});

await test("pacing: one batch a minute (100, 50 in the first week); a tick before then sends nothing; someone who unsubscribes meanwhile is skipped", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 150);
    const { id } = await approved(t);
    const now = Date.now();
    await t.list.tick(now);
    assert.equal(emailsSent(), 15, "the slice");
    await t.list.tick(now + WAIT);
    assert.equal(sent.batches[1].body.length, NEWSLETTER_LIMITS.perMinute);
    assert.equal(t.list.nextAt(), now + WAIT + NEWSLETTER_LIMITS.tickMs);
    await t.list.tick(now + WAIT + 30_000);
    assert.equal(sent.batches.length, 2, "not before the minute");
    const later = (t.c.sql.exec("SELECT email FROM newsletter_send WHERE status = 'queued' LIMIT 1").toArray()[0] as any).email;
    t.list.unsubscribe(later);
    await t.list.tick(now + WAIT + NEWSLETTER_LIMITS.tickMs);
    assert.equal(sent.batches.length, 3);
    assert.equal(sent.batches[2].body.length, 34);
    assert.equal(t.list.get(id)!.status, "sent");
    assert.equal(t.list.nextAt(), null);
    const skipped = t.c.sql.exec("SELECT status FROM newsletter_send WHERE address = ?", later).toArray()[0] as any;
    assert.equal(skipped.status, "skipped");
  } finally {
    t.c.cleanup();
  }
  const y = await setup({ postal: true, young: true });
  try {
    seed(y, 600);
    const { id } = await approved(y);
    const now = Date.now();
    await y.list.tick(now);
    await y.list.tick(now + WAIT);
    assert.equal(sent.batches[1].body.length, NEWSLETTER_LIMITS.perMinuteYoung);
    assert.equal(y.list.get(id)!.status, "sending");
  } finally {
    y.c.cleanup();
  }
});

await test("caps: free 100 a day (half in the first week); the rest waits for tomorrow", async () => {
  const t = await setup({ postal: true, paid: false });
  try {
    seed(t, 120);
    const { id } = await approved(t);
    const now = Date.now();
    await t.list.tick(now);
    await t.list.tick(now + WAIT);
    assert.equal(emailsSent(), NEWSLETTER_LIMITS.daily.free);
    await t.list.tick(now + WAIT + NEWSLETTER_LIMITS.tickMs);
    assert.equal(emailsSent(), 100, "the limit holds");
    const n = t.list.get(id)!;
    assert.equal(n.status, "sending");
    assert.match(String(n.note), /today's limit of 100/);
    assert.ok(Number(n.next_at) > now + 60_000 && new Date(Number(n.next_at)).toISOString().endsWith("T00:01:00.000Z"), "tomorrow");
  } finally {
    t.c.cleanup();
  }
  const y = await setup({ postal: true, paid: false, young: true });
  try {
    seed(y, 120);
    await approved(y);
    const now = Date.now();
    for (const at of [now, now + WAIT, now + WAIT + NEWSLETTER_LIMITS.tickMs]) await y.list.tick(at);
    assert.equal(emailsSent(), 50);
  } finally {
    y.c.cleanup();
  }
});

await test("breaker, pause and APP_MAIL_OFF stop a newsletter mid-way; sendToList again (a new approval) sends only the rest", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 150);
    const { id } = await approved(t);
    const now = Date.now();
    await t.list.tick(now);
    assert.equal(emailsSent(), 15);
    await tripBreaker(t.c.workerEnv.DB, "test");
    await t.list.tick(now + WAIT);
    assert.equal(emailsSent(), 15);
    assert.equal(t.list.get(id)!.status, "stopped");
    assert.match(String(t.list.get(id)!.note), /paused on OpenPolsia for all companies/);
    // While tripped, approving refuses
    const again = await t.tool("sendToList", { id });
    assert.ok(again.card, JSON.stringify(again));
    assert.equal(again.recipients, 135, "only those who didn't get it");
    const refused = (await decideCard(t.sender, again.card, "approve", undefined, undefined, t.c.apps.cardActions())) as any;
    assert.match(refused.error, /paused on OpenPolsia/);
    await resetBreaker(t.c.workerEnv.DB);
    const ok = (await decideCard(t.sender, again.card, "approve", undefined, undefined, t.c.apps.cardActions())) as any;
    assert.ok(!ok.error, ok.error);
    await drain(t, id);
    const all = new Set(sent.batches.flatMap((b) => b.body.map((e: any) => e.to[0])));
    assert.equal(all.size, 150, "nobody twice");
    assert.equal(emailsSent(), 150);
    assert.equal(t.list.get(id)!.status, "sent");
  } finally {
    t.c.cleanup();
  }
  const p = await setup({ postal: true });
  try {
    seed(p, 150);
    const { id } = await approved(p);
    const now = Date.now();
    await p.list.tick(now);
    // A spam complaint from the newsletter: unsubscribed and suppressed, not counted toward app email's pause
    const [r] = p.c.sql.exec("SELECT resend_id, email FROM newsletter_send WHERE status = 'sent' LIMIT 1").toArray() as any[];
    p.c.apps.appMailEvent({ type: "complained", resendId: r.resend_id, app: "newsletter", env: "production", to: r.email, at: Date.now(), newsletter: true });
    assert.equal((p.c.sql.exec("SELECT status FROM newsletter_send WHERE resend_id = ?", r.resend_id).toArray()[0] as any).status, "complained");
    assert.equal(p.rows().find((s) => s.email === r.email).status, "unsubscribed", "a complaint unsubscribes");
    assert.ok(p.c.apps.mail.isSuppressed(r.email), "and suppresses");
    assert.equal(p.c.apps.mail.paused(), null);
    // The company's email paused (its apps' bounces): the newsletter stops
    p.c.apps.mail.pause("4 of your apps' emails bounced within 10 minutes.");
    await p.list.tick(now + WAIT);
    assert.equal(sent.batches.length, 1);
    assert.equal(p.list.get(id)!.status, "stopped");
    assert.match(String(p.list.get(id)!.note), /company's email is paused/);
    assert.match((await p.tool("sendToList", { id })).error, /paused/);
  } finally {
    p.c.cleanup();
  }
  const o = await setup({ postal: true });
  try {
    seed(o, 3);
    const { id } = await approved(o);
    o.c.workerEnv.APP_MAIL_OFF = "1";
    await o.list.tick();
    assert.equal(sent.batches.length, 0);
    assert.equal(o.list.get(id)!.status, "stopped");
  } finally {
    o.c.cleanup();
  }
});

await test("a refused batch is retried (places given back), then stops after 5; a bounce marks the send; a rejected card puts it back", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 2);
    const { id } = await approved(t);
    sent.status = 500;
    let now = Date.now();
    for (let i = 0; i < NEWSLETTER_LIMITS.failuresBeforeStop; i++) {
      await t.list.tick(now);
      now = Number(t.list.get(id)!.next_at || now) + 1;
    }
    assert.equal(t.list.get(id)!.status, "stopped");
    assert.match(String(t.list.get(id)!.note), /refused 5 times/);
    assert.equal((t.c.sql.exec("SELECT n FROM mail_quota WHERE kind = 'newsletter'").toArray()[0] as any)?.n ?? 0, 0, "places given back");
  } finally {
    t.c.cleanup();
  }
  const b = await setup({ postal: true });
  try {
    seed(b, 2);
    const { id } = await approved(b);
    await b.list.tick();
    const r = b.c.sql.exec("SELECT resend_id, email FROM newsletter_send WHERE status = 'sent' LIMIT 1").toArray()[0] as any;
    b.c.apps.appMailEvent({ type: "bounced", bounceType: "Permanent", resendId: r.resend_id, app: "newsletter", env: "production", to: r.email, at: Date.now(), newsletter: true });
    assert.equal((b.c.sql.exec("SELECT status FROM newsletter_send WHERE resend_id = ?", r.resend_id).toArray()[0] as any).status, "bounced");
    assert.ok(b.c.apps.mail.isSuppressed(r.email));
    const o = await b.tool("listSubscribers");
    assert.equal(o.list.suppressed, 1);
    assert.equal(o.list.sendable, 1);
    await drain(b, id);
    assert.equal(b.list.get(id)!.status, "sent");
    // A sent newsletter with someone new to reach: a card for them; rejecting it leaves it sent
    seed(b, 1, "confirmed", "new");
    const more = await b.tool("sendToList", { id });
    assert.equal(more.recipients, 1);
    await decideCard(b.sender, more.card, "reject", undefined, undefined, b.c.apps.cardActions());
    assert.equal(b.list.get(id)!.status, "sent");
  } finally {
    b.c.cleanup();
  }
});

await test("one address Resend refuses fails alone: the batch is split, that one is marked failed, the rest goes", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 9);
    seed(t, 1, "confirmed", "bad");
    const { id } = await approved(t);
    await drain(t, id);
    assert.equal(t.list.get(id)!.status, "sent");
    assert.equal(emailsSent(), 9, "everyone but the refused address");
    const failed = t.c.sql.exec("SELECT email FROM newsletter_send WHERE status = 'failed'").toArray() as any[];
    assert.deepEqual(failed.map((x) => x.email), ["bad0@example.com"]);
    const billed = t.c.sql.exec("SELECT amount FROM usage_month WHERE app = 'newsletter' AND metric = 'emails'").toArray()[0] as any;
    assert.equal(billed.amount, 10, "9 sent and the test");
  } finally {
    t.c.cleanup();
  }
});

await test("sendToList stop ends a send in progress; again makes a card for the rest; the test respects a pause; newsletter events carry their own tag", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 50);
    const { id } = await approved(t);
    await t.list.tick();
    assert.equal(emailsSent(), 5);
    const stopped = await t.tool("sendToList", { id, stop: true });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.sent, 5);
    assert.equal(t.list.get(id)!.status, "stopped");
    assert.equal(t.list.nextAt(), null);
    await t.list.tick(Date.now() + WAIT);
    assert.equal(emailsSent(), 5, "nothing more");
    assert.match((await t.tool("sendToList", { id, stop: true })).error, /isn't being sent/);
    const again = await t.tool("sendToList", { id });
    assert.equal(again.recipients, 45);
    // A paused company gets no test either
    t.c.apps.mail.pause("test");
    assert.match((await t.tool("sendToList", { id: (await t.tool("draftNewsletter", { subject: "Two", markdown: "Hi" })).newsletter.id, test: true })).error, /No test now: the company's email is paused/);
    // Newsletter email carries op_kind newsletter; the webhook reads it
    const tags = sent.batches[0].body[0].tags;
    assert.deepEqual(tags.find((x: any) => x.name === "op_kind"), { name: "op_kind", value: "newsletter" });
    assert.deepEqual(eventTags(tags), { companyId: "c1", app: "newsletter", env: "production", newsletter: true });
    assert.deepEqual(eventTags([{ name: "op_company", value: "c1" }, { name: "op_app", value: "newsletter" }, { name: "op_env", value: "production" }]), { companyId: "c1", app: "newsletter", env: "production" }, "an app named newsletter isn't one");
  } finally {
    t.c.cleanup();
  }
});

// ---------- Rendering ----------

await test("markdown: escaped, only http(s) and mailto links; the footer has the address and Unsubscribe", () => {
  const html = markdownToHtml('<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://a.example/?q=1&b=2) **b** *i*');
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /href="javascript/);
  assert.match(html, /<a href="https:\/\/a\.example\/\?q=1&amp;b=2">ok<\/a>/);
  assert.match(html, /<strong>b<\/strong> <em>i<\/em>/);
  const r = renderNewsletter({ subject: "S", format: "markdown", body: "Hi <b>" }, { name: "A & B", postal: "Main St 1, Town", site: "acme", siteHost: "acme.openpolsia.app" }, "https://openpolsia.com/list/unsubscribe?c=c1&a=x&s=y");
  assert.match(r.html, /Hi &lt;b&gt;/);
  assert.match(r.html, /A &amp; B · Main St 1, Town/);
  assert.match(r.html, />Unsubscribe<\/a>/);
  assert.doesNotMatch(r.html.replace(/href="[^"]*"/g, ""), /list\/unsubscribe/, "no raw unsubscribe URL as text in the html");
});

await test("a company that holds customer data (customer-data.ts), with Resend's DPA: its test and its newsletter go out", async () => {
  const t = await setup({ postal: true });
  try {
    seed(t, 5);
    const { id } = await approved(t);
    t.db.exec(`ALTER TABLE company ADD COLUMN customer_data_at TEXT`);
    t.db.prepare(`UPDATE company SET customer_data_at = ? WHERE id = 'c1'`).run(new Date().toISOString());
    forgetSwitch();
    const d = await t.tool("draftNewsletter", { subject: "Two", markdown: "Hi" });
    assert.equal((await t.tool("sendToList", { id: d.newsletter.id, test: true })).error, undefined);
    const before = emailsSent();
    await t.list.tick();
    assert.ok(emailsSent() > before, "on its way (the first ones: the send warms up)");
    assert.notEqual(t.list.get(id)!.status, "stopped");
  } finally {
    forgetSwitch();
    t.c.cleanup();
  }
});

await test("a company that holds customer data (customer-data.ts): no test and no send through Resend while it has no DPA; the send stops with why", async () => {
  const t = await setup({ postal: true });
  PROCESSORS.resend.dpa = false;
  try {
    seed(t, 5);
    const { id } = await approved(t);
    t.db.exec(`ALTER TABLE company ADD COLUMN customer_data_at TEXT`);
    t.db.prepare(`UPDATE company SET customer_data_at = ? WHERE id = 'c1'`).run(new Date().toISOString());
    forgetSwitch();
    const d = await t.tool("draftNewsletter", { subject: "Two", markdown: "Hi" });
    assert.match((await t.tool("sendToList", { id: d.newsletter.id, test: true })).error, /^No test: This company only uses providers with a data processing agreement.*Resend has none yet/);
    const before = sent.single.length;
    await t.list.tick();
    assert.equal(emailsSent(), 0, "nothing went out");
    assert.equal(sent.single.length, before);
    assert.equal(t.list.get(id)!.status, "stopped");
  } finally {
    PROCESSORS.resend.dpa = true;
    forgetSwitch();
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
