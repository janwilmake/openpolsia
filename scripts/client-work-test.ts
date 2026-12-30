// Tests for the client-work skill's app templates (skills/client-work/*.md):
// their files exactly as the skill serves them, deployed to a company's
// preview (scripts/app-fakes.ts: the app code really runs; the Worker
// Loader, AppHosts and SQLite are fakes), then: the platform's login as the
// recipes use it (handleAuth and getUser, app-auth.ts: only allowed
// addresses get a link, the same answer for everyone, one use, 15 minutes,
// a GET only shows the button, a session cookie, sign out, the platform's
// links per visitor, forms from other sites refused); the CMS (blocks on
// the pages, escaped, edits and history, images into env.FILES and back);
// the review box (only on preview hosts, comments and approvals stored,
// limits, the founder's emails); proposals (a secret link per proposal
// without a request, the document hash, signing once, a changed text
// refused, the record, both emails, the deposit link, expiry); the
// customer portal (only the customer's own rows, Stripe invoices and the
// billing portal, unknown addresses get no link); and the monthly report's
// scheduled-task prompt. Resend and Stripe are faked.
// Run: node scripts/check.mjs client-work
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { fakeCompany } from "./app-fakes";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { STRIPE_API_HOST } from "../src/capabilities/payments/stripe-connect";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { AppGateway } from "../src/capabilities/hosting/apps";
import { APP_AUTH_API_HOST, APP_AUTH_LIMITS, resetAppAuthOnCache } from "../src/capabilities/hosting/app-auth";
import { hostControlOf } from "./app-fakes";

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

const ROOT = process.env.OP_ROOT || process.cwd();
const SKILL = join(ROOT, "skills/client-work");
const md = (f: string) => readFileSync(join(SKILL, f), "utf8");

/** A recipe's files, as the skill serves them: each "## apps/<app>/<file>" heading and its code block */
function files(f: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of md(f).matchAll(/^## apps\/[^/\s]+\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) {
    assert.ok(!(m[1] in out), `${f}: ${m[1]} once`);
    out[m[1]] = m[2] + "\n";
  }
  return out;
}
// proposal.md's example is valid until 2027-01-31
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T12:00:00Z") });
const LIB = files("lib.md");
const CMS = files("cms.md");
const REVIEW = files("review.md");
const PROPOSAL = files("proposal.md");
const PORTAL = files("portal.md");

/** Replace one line of a template (it must be there) */
function swap(code: string, from: string | RegExp, to: string): string {
  assert.ok(typeof from === "string" ? code.includes(from) : from.test(code), `the template has ${from}`);
  return code.replace(from, to);
}

// ---------- Resend and Stripe, faked ----------

const emails: any[] = [];
const stripeCalls: { method: string; path: string; body: URLSearchParams }[] = [];
const customers: { id: string; email: string; metadata?: Record<string, string> }[] = [{ id: "cus_ada", email: "ada@example.com" }];
/** The founder's own Stripe account, shared by their solo companies: the company the proxy names */
let sharedAs: string | null = null;
/** The app's gateway (the platform's sign-in API), as globalOutbound would route it */
let gateway: AppGateway | null = null;
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === APP_AUTH_API_HOST) return gateway!.fetch(req);
  if (u.hostname === "api.resend.com" && u.pathname === "/emails") {
    emails.push(await req.json());
    return Response.json({ id: `email_${emails.length}` });
  }
  if (u.hostname === STRIPE_API_HOST) {
    const body = new URLSearchParams(req.method === "POST" ? await req.text() : "");
    stripeCalls.push({ method: req.method, path: u.pathname + u.search, body });
    if (u.pathname === "/v1/customers") return Response.json({ data: customers.filter((c) => c.email === u.searchParams.get("email")) }, { headers: sharedAs ? { "openpolsia-company": sharedAs } : {} });
    if (u.pathname === "/v1/invoices") {
      if (u.searchParams.get("customer") !== "cus_ada") return Response.json({ data: [] });
      return Response.json({
        data: [
          { status: "paid", created: 1796083200, number: "ACME-0001", currency: "eur", total: 12000, hosted_invoice_url: "https://invoice.stripe.com/i/acct_1/test_1" },
          { status: "draft", created: 1796083200, number: null, currency: "eur", total: 999, hosted_invoice_url: null },
          { status: "open", created: 1796083200, number: "ACME-0002", currency: "eur", total: 5000, hosted_invoice_url: "javascript:alert(1)" }
        ]
      });
    }
    if (u.pathname === "/v1/billing_portal/sessions") return Response.json({ url: "https://billing.stripe.com/p/session/test_1" });
    return Response.json({ error: { message: "not faked: " + u.pathname } }, { status: 404 });
  }
  throw new Error("no internet in tests: " + u.hostname);
}) as typeof fetch;

// ---------- env.FILES: an in-memory bucket, and D1 for its usage rows ----------

function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType?: string }) => ({ key, size: o.bytes.byteLength, uploaded: ((o as { at?: Date }).at ??= new Date()), httpMetadata: { contentType: o.contentType } });
  return {
    objects,
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { ...meta(key, o), body: new Response(o.bytes).body } : null;
    },
    async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType });
      return meta(key, objects.get(key)!);
    },
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    }
  };
}

/** The company's D1 stub, with the files' tables on SQLite in front of it */
function filesD1(stub: any) {
  const db = new DatabaseSync(":memory:");
  for (const m of ["0013_daily_caps.sql", "0022_files.sql"]) db.exec(readFileSync(join(ROOT, "migrations", m), "utf8"));
  const local = (q: string) => /\b(file_object|file_cleanup|daily_cap)\b/.test(q);
  const stmt = (q: string, args: any[]) => ({
    first: async () => (local(q) ? ((db.prepare(q).get(...args) as any) ?? null) : stub.prepare(q).bind(...args).first()),
    run: async () => (local(q) ? db.prepare(q).run(...args) : stub.prepare(q).bind(...args).run()),
    all: async () => (local(q) ? { results: db.prepare(q).all(...args) } : stub.prepare(q).bind(...args).all())
  });
  const batch = async (stmts: any[]) => Promise.all(stmts.map((s) => s.all()));
  return { prepare: (q: string) => ({ ...stmt(q, []), bind: (...args: any[]) => stmt(q, args) }), batch };
}

// ---------- A company with one app of a recipe ----------

const PREVIEW_HOST = (app: string) => `${app}--preview-abcd1234--acme.openpolsia.app`;
const LIVE_HOST = (app: string) => `${app}--acme.openpolsia.app`;

async function setup(app: string, appFiles: Record<string, string>, o: { stripe?: boolean; filesBucket?: boolean } = {}) {
  resetAppAuthOnCache();
  const c = fakeCompany();
  if (o.filesBucket) c.workerEnv.FILES = memoryR2();
  // daily_cap on SQLite: the sign-in API's limits
  c.workerEnv.DB = filesD1(c.workerEnv.DB);
  // The company DO's door for the sign-in API (single-use ids)
  c.workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp), appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))) }) };
  gateway = Object.assign(Object.create(AppGateway.prototype), { env: c.workerEnv, ctx: { props: { companyId: "c1", app, tier: "paid", env: "preview" }, waitUntil() {} } }) as AppGateway;
  if (o.stripe) {
    const s = c.apps.stripe as any;
    s.ensureApp = async () => ({});
    s.appEnv = async () => ({ STRIPE_API_HOST, STRIPE_KEY: "opsk_test_portal", STRIPE_WEBHOOK_SECRET: "whsec_portal" });
  }
  for (const [p, content] of Object.entries(appFiles)) c.write(`apps/${app}/${p}`, content);
  const out = await c.apps.deploy({ name: app }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  let n = 0;
  const req = async (path: string, init: RequestInit & { ip?: string; host?: string; cookie?: string; origin?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", init.ip ?? `203.0.113.${++n % 250}`);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.origin) headers.set("origin", init.origin);
    // A browser on the app's own pages (another site's request says so: origin)
    else if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin");
    const r = await c.apps.serve(app, "preview", new Request(`https://${init.host ?? PREVIEW_HOST(app)}${path}`, { ...init, headers, redirect: "manual" }));
    assert.equal(r.error, undefined, String(r.error));
    return r.response;
  };
  const rows = async (sql: string) => {
    const q = (await c.apps.queryDb({ name: app, env: "preview", sql })) as any;
    assert.equal(q.error, undefined, String(q.error));
    return q.rows as any[];
  };
  const logs = async () => {
    await c.hosts.settle();
    c.apps.flushLogs();
    return readAppLogs(c.sql, { app, env: "preview", limit: 200 }).map((l) => `${l.level} ${l.text}`);
  };
  return { c, req, rows, logs };
}
type T = Awaited<ReturnType<typeof setup>>;

const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

/** The link in the last sign-in email to this address */
function linkIn(email: string): URL {
  const mail = emails.find((e) => e.to === email);
  assert.ok(mail, `a sign-in email to ${email}`);
  return new URL(mail.text.match(/https:\/\/\S+\/auth\/email\?t=\S+/)![0]);
}

/** Sign in by email link (the platform's, handleAuth); the session cookie */
async function login(t: T, email: string, host?: string): Promise<string> {
  emails.length = 0;
  const asked = await t.req("/auth/email", { ...form({ email }), host });
  assert.equal(asked.status, 200);
  assert.match(await asked.text(), /a sign-in link is on its way/);
  const link = linkIn(email);
  const shown = await t.req(link.pathname + link.search, { host });
  assert.equal(shown.status, 200);
  assert.match(await shown.text(), /<button type="submit"[^>]*>Sign in<\/button>/, "a GET only shows the button");
  assert.equal(shown.headers.get("set-cookie"), null);
  const done = await t.req("/auth/email", { ...form({ t: link.searchParams.get("t")! }), host });
  assert.equal(done.status, 303);
  const set = done.headers.getSetCookie().find((l) => l.startsWith("__Host-op_session=")) || "";
  assert.match(set, /^__Host-op_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
  return set.split(";")[0];
}

// =====================================================================

await test("the skill serves each template's files, and their settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(LIB), ["lib.js"]);
  assert.deepEqual(Object.keys(CMS), ["index.js"]);
  assert.deepEqual(Object.keys(REVIEW).sort(), ["index.js", "review-bar.js", "review.js"]);
  assert.deepEqual(Object.keys(PROPOSAL).sort(), ["index.js", "openpolsia.json", "proposals.js"]);
  assert.deepEqual(Object.keys(PORTAL).sort(), ["index.js", "portal.js"]);
  const settings = parseAppSettings(PROPOSAL["openpolsia.json"]);
  assert.ok(!("error" in settings), JSON.stringify(settings));
  assert.equal((settings as any).email, true);
  const skill = md("SKILL.md");
  for (const f of ["lib.md", "cms.md", "review.md", "proposal.md", "monthly.md", "portal.md"]) assert.ok(skill.includes(f), `SKILL.md names ${f}`);
  // Every template's own module imports are files the skill gives
  for (const [name, set] of Object.entries({ cms: { ...LIB, ...CMS }, review: { ...LIB, ...REVIEW }, proposal: { ...LIB, ...PROPOSAL }, portal: { ...LIB, ...PORTAL } })) {
    for (const [f, code] of Object.entries(set)) for (const [, dep] of code.matchAll(/from "\.\/([a-z-]+\.js)"/g)) assert.ok(dep === "__openpolsia.js" || dep in set, `${name}/${f} imports ${dep}`);
  }
});

// ---------- The CMS ----------

const CMS_HTML = `<!doctype html><html><head><title>Bakery</title></head><body><h1>{{headline}}</h1><p>{{hours}}</p><img src="{{photo}}" alt="The shop"><p>{{unknown}}</p>
<form method="post" action="/signup"><input type="email" name="email"><button>Join</button></form></body></html>`;
const cmsFiles = () => ({ ...LIB, ...CMS, "index.html": CMS_HTML, "openpolsia.json": JSON.stringify({ email: true, auth: true }) });

await test("cms: the pages show the blocks (defaults, escaped, line breaks); /admin needs a login; only editors get a link, the same answer for everyone", async () => {
  const t = await setup("site", cmsFiles(), { filesBucket: true });
  try {
    const home = await t.req("/");
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /<h1>Fresh bread, every morning<\/h1>/);
    assert.match(html, /<p>Tue-Sat 7:00-15:00<br>Sun 8:00-12:00<\/p>/);
    assert.match(html, /<img src="\/images\/shop\.jpg"/);
    assert.match(html, /\{\{unknown\}\}/, "an unknown block stays as it is");
    assert.equal(home.headers.get("cache-control"), "no-cache");
    // Sign-ups keep working
    assert.equal((await t.req("/signup", form({ email: "x@example.com" }))).status, 200);
    assert.equal((await t.rows("SELECT email FROM signups")).length, 1);
    // /admin: to the sign-in page (Google and the email form)
    const admin = await t.req("/admin");
    assert.equal(admin.status, 303);
    assert.match(admin.headers.get("location") || "", /\/auth\/login\?next=%2Fadmin$/);
    const loginPage = await (await t.req("/auth/login?next=%2Fadmin")).text();
    assert.match(loginPage, /<input type="email" name="email" required/);
    assert.match(loginPage, /Sign in with Google/);
    assert.match(loginPage, /Sign in to Bakery De Vries/);
    // Not an editor: the same answer, no email
    emails.length = 0;
    const other = await t.req("/auth/email", form({ email: "intruder@example.com" }));
    const otherText = await other.text();
    assert.match(otherText, /If intruder@example\.com can sign in here, a sign-in link is on its way/);
    assert.equal(emails.length, 0);
    assert.match(await (await t.req("/auth/email", form({ email: "not an email" }))).text(), /valid email address/);
    // An editor (any case): the link by email, from the site's address
    emails.length = 0;
    const mine = await t.req("/auth/email", form({ email: "Owner@Bakery.example " }));
    assert.equal((await mine.text()).replace("owner@bakery.example", "X"), otherText.replace("intruder@example.com", "X"), "the same answer");
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, "owner@bakery.example");
    assert.equal(emails[0].from, "Bakery De Vries <hello@bakery.example>");
    assert.match(emails[0].subject, /Your sign-in link for Bakery De Vries/);
    assert.match(emails[0].text, /works once, for 15 minutes/);
    // testAppWrite (the founder's AI) posts as the app's own page: the form takes it
    emails.length = 0;
    const tested = (await t.c.apps.test({ name: "site", path: "/auth/email", method: "POST", body: "email=owner%40bakery.example", contentType: "application/x-www-form-urlencoded" }, "acme")) as any;
    assert.equal(tested.error, undefined, String(tested.error));
    assert.notEqual(tested.status, 403, "testAppWrite isn't refused by the sign-in form");
    assert.equal(emails.length, 1, "the sign-in email of a testAppWrite");
    // A form from another site (or another app on the apps domain): refused
    assert.equal((await t.req("/auth/email", { ...form({ email: "owner@bakery.example" }), origin: "https://evil.example" })).status, 403);
    assert.equal((await t.req("/auth/email", { ...form({ email: "owner@bakery.example" }), headers: { "sec-fetch-site": "same-site" } })).status, 403);
  } finally {
    t.c.cleanup();
  }
});

await test("cms: the sign-in link works once and for 15 minutes; a session for 30 days; sign out ends it; the platform's links per visitor", async () => {
  const t = await setup("site", cmsFiles(), { filesBucket: true });
  const realNow = Date.now;
  try {
    const cookie = await login(t, "owner@bakery.example");
    const page = await t.req("/admin", { cookie });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Signed in as owner@bakery\.example/);
    // Taken out of EDITORS: out at the next request, with the same session
    t.c.write("apps/site/index.js", swap(CMS["index.js"], 'const EDITORS = ["owner@bakery.example"];', 'const EDITORS = ["new@bakery.example"];'));
    assert.equal((await t.c.apps.deploy({ name: "site" }, "acme")).error, undefined);
    const gone = await t.req("/admin", { cookie });
    assert.equal(gone.status, 303);
    assert.match(gone.headers.get("location") || "", /\/auth\/login\?next=%2Fadmin$/);
    t.c.write("apps/site/index.js", CMS["index.js"]);
    assert.equal((await t.c.apps.deploy({ name: "site" }, "acme")).error, undefined);
    assert.equal((await t.req("/admin", { cookie })).status, 200, "back in the list: in again");
    assert.match(md("cms.md"), /signOutUsers "production" signs every editor out/);
    // A new link: 16 minutes later it has expired; within 15 it works, once
    emails.length = 0;
    await t.req("/auth/email", form({ email: "owner@bakery.example" }));
    const tval = linkIn("owner@bakery.example").searchParams.get("t")!;
    Date.now = () => realNow() + 16 * 60_000;
    assert.equal((await t.req("/auth/email", form({ t: tval }))).status, 400, "expired");
    Date.now = realNow;
    assert.equal((await t.req("/auth/email", form({ t: tval }))).status, 303, "in time");
    assert.equal((await t.req("/auth/email", form({ t: tval }))).status, 400, "used");
    assert.equal((await t.req("/auth/email", form({ t: "nope" }))).status, 400);
    // A session cookie made up, or after 30 days: not signed in
    assert.equal((await t.req("/admin", { cookie: "__Host-op_session=" + "a".repeat(64) })).status, 303);
    Date.now = () => realNow() + 31 * 86_400_000;
    assert.equal((await t.req("/admin", { cookie })).status, 303, "the session ended");
    Date.now = realNow;
    // Sign out (a POST from the site): the browser's cookie is gone
    const out = await t.req("/auth/logout", { method: "POST", cookie });
    assert.equal(out.status, 303);
    assert.match(out.headers.get("set-cookie") || "", /^__Host-op_session=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0/);
    // Everyone out (setAppEnabled signOutUsers): the old cookie stops working too
    t.c.apps.signOutUsers("site", "preview");
    assert.equal((await t.req("/admin", { cookie })).status, 303);
    // The platform's links per visitor a day
    for (let i = 0; i < APP_AUTH_LIMITS.linksPerIpPerDay; i++) assert.equal((await t.req("/auth/email", { ...form({ email: "someone@example.com" }), ip: "198.51.100.7" })).status, 200);
    assert.equal((await t.req("/auth/email", { ...form({ email: "owner@bakery.example" }), ip: "198.51.100.7" })).status, 429);
    assert.equal((await t.req("/auth/email", { ...form({ email: "owner@bakery.example" }), ip: "198.51.100.8" })).status, 200, "another visitor");
  } finally {
    Date.now = realNow;
    t.c.cleanup();
  }
});

await test("cms: an editor saves text (escaped on the page, kept in the history) and a photo (into env.FILES, served back); other types and other sites are refused", async () => {
  const t = await setup("site", cmsFiles(), { filesBucket: true });
  try {
    const cookie = await login(t, "owner@bakery.example");
    const fd = new FormData();
    fd.append("headline", "Bread & <b>cake</b>");
    fd.append("hours", "Mon closed\r\nTue-Sun 7-15");
    fd.append("photo", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: "image/png" }), "shop.png");
    const saved = await t.req("/admin", { method: "POST", body: fd, cookie });
    assert.equal(saved.status, 303);
    assert.match(saved.headers.get("location") || "", /\/admin\?saved=1$/);
    const html = await (await t.req("/")).text();
    assert.match(html, /<h1>Bread &#38; &#60;b&#62;cake&#60;\/b&#62;<\/h1>/, "no HTML from the form");
    assert.match(html, /<p>Mon closed<br>Tue-Sun 7-15<\/p>/);
    const src = html.match(/<img src="(\/cms\/photo-\d+\.png)"/)![1];
    const keys = [...(t.c.workerEnv.FILES as any).objects.keys()];
    assert.ok(keys.length === 1 && keys[0].endsWith("/apps/site/preview" + src), `the photo is in the preview's own files: ${keys}`);
    const img = await t.req(src);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.equal(img.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual([...new Uint8Array(await img.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    assert.equal((await t.req("/cms/../secret.png")).status, 404);
    assert.equal((await t.req("/cms/photo-1.png")).status, 404);
    // The history: who changed what; saving the same text again adds nothing
    const hist = await t.rows("SELECT key, value, by FROM cms_history ORDER BY id");
    assert.deepEqual(hist.map((r) => r.key), ["headline", "hours", "photo"]);
    assert.ok(hist.every((r) => r.by === "owner@bakery.example"));
    const again = new FormData();
    again.append("headline", "Bread & <b>cake</b>");
    await t.req("/admin", { method: "POST", body: again, cookie });
    assert.equal((await t.rows("SELECT COUNT(*) AS n FROM cms_history"))[0].n, 3);
    // The edit form shows the current values, escaped
    assert.match(await (await t.req("/admin?saved=1", { cookie })).text(), /<b>Saved\.<\/b>[\s\S]*value="Bread &#38; &#60;b&#62;cake&#60;\/b&#62;"/);
    // An SVG (scripts) or too big: refused; another site's form: refused; no login: refused
    const svg = new FormData();
    svg.append("photo", new Blob(["<svg onload=alert(1)>"], { type: "image/svg+xml" }), "x.svg");
    assert.equal((await t.req("/admin", { method: "POST", body: svg, cookie })).status, 400);
    const big = new FormData();
    big.append("photo", new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: "image/jpeg" }), "big.jpg");
    assert.equal((await t.req("/admin", { method: "POST", body: big, cookie })).status, 400);
    const evil = new FormData();
    evil.append("headline", "Hacked");
    assert.equal((await t.req("/admin", { method: "POST", body: evil, cookie, origin: "https://evil.example" })).status, 403);
    assert.equal((await t.req("/admin", { method: "POST", body: evil })).status, 303, "no session: to the login");
    assert.doesNotMatch(await (await t.req("/")).text(), /Hacked/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- Review links ----------

const reviewFiles = () => ({
  ...LIB,
  ...REVIEW,
  "index.html": "<!doctype html><html><body><h1>Draft</h1></body></html>",
  "about.html": "<h1>About</h1>",
  "openpolsia.json": JSON.stringify({ email: true })
});
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });

await test("review: the box only on the preview's pages; the live host has none and its review addresses are 404", async () => {
  const t = await setup("site", reviewFiles());
  try {
    const page = await (await t.req("/")).text();
    assert.match(page, /<h1>Draft<\/h1><script src="\/review-bar\.js" defer><\/script><\/body>/);
    assert.match(await (await t.req("/about")).text(), /<h1>About<\/h1><script src="\/review-bar\.js" defer><\/script>$/, "no </body>: at the end");
    const bar = await t.req("/review-bar.js");
    assert.match(bar.headers.get("content-type") || "", /javascript/);
    assert.match(await bar.text(), /textContent: c\.name \+ ": " \+ c\.text/, "comments shown as text, never as HTML");
    const live = LIVE_HOST("site");
    assert.doesNotMatch(await (await t.req("/", { host: live })).text(), /review-bar/);
    assert.equal((await t.req("/_review/comments?page=/", { host: live })).status, 404);
    assert.equal((await t.req("/_review/comment", { ...json({ name: "A", page: "/", text: "x" }), host: live })).status, 404);
    assert.equal((await t.req("/_review/comment", { ...json({ name: "A", page: "/", text: "x" }), host: "site--acme.firmkit.cloud" })).status, 404);
  } finally {
    t.c.cleanup();
  }
});

await test("review: comments and approvals are stored and listed per page; the founder gets an approval at once and comments at most once an hour; limits, other sites and a closed review are refused", async () => {
  const t = await setup("site", reviewFiles());
  try {
    emails.length = 0;
    const ok = async (path: string, body: unknown, ip?: string) => {
      const r = await t.req(path, { ...json(body), ip });
      return { status: r.status, body: (await r.json()) as any };
    };
    assert.deepEqual(await ok("/_review/comment", { name: "Bram", page: "/", text: "Bigger logo please" }), { status: 200, body: { ok: true } });
    assert.deepEqual(await ok("/_review/comment", { name: "Bram", page: "/about", text: "<script>alert(1)</script>" }), { status: 200, body: { ok: true } });
    const list = (await (await t.req("/_review/comments?page=%2F")).json()) as any;
    assert.deepEqual(list.comments.map((c: any) => [c.name, c.text]), [["Bram", "Bigger logo please"]]);
    // One email about comments in the hour
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, "founder@acme.example");
    assert.match(emails[0].subject, /New comments on the preview/);
    assert.match(emails[0].text, /Bram on \/:\n\nBigger logo please/);
    // An approval: always an email
    assert.deepEqual(await ok("/_review/approve", { name: "Bram", page: "/" }), { status: 200, body: { ok: true } });
    assert.equal(emails.length, 2);
    assert.match(emails[1].subject, /Approved by Bram/);
    assert.deepEqual((await t.rows("SELECT name, page FROM review_approval")).map((r) => [r.name, r.page]), [["Bram", "/"]]);
    // Checks
    assert.equal((await ok("/_review/comment", { name: "", page: "/", text: "x" })).status, 400);
    assert.equal((await ok("/_review/comment", { name: "A", page: "/", text: "" })).status, 400);
    assert.equal((await ok("/_review/comment", { name: "A", page: "/", text: "x".repeat(2001) })).status, 400);
    assert.equal((await ok("/_review/comment", { name: "A", page: "https://evil.example/", text: "x" })).status, 400);
    assert.equal((await t.req("/_review/comment", { ...json({ name: "A", page: "/", text: "x" }), origin: "https://evil.example" })).status, 403);
    assert.equal((await t.req("/_review/comment")).status, 404, "a GET");
    for (let i = 0; i < 30; i++) assert.equal((await ok("/_review/comment", { name: "Spam", page: "/", text: "x" + i }, "198.51.100.9")).status, 200);
    assert.equal((await ok("/_review/comment", { name: "Spam", page: "/", text: "one more" }, "198.51.100.9")).status, 429);
    assert.equal(emails.length, 2, "no more comment emails within the hour");
    assert.ok((await t.rows("SELECT who FROM review_comment")).every((r) => /^[a-f0-9]{32}$/.test(r.who)), "IPs hashed");
  } finally {
    t.c.cleanup();
  }
  // Closed: the box stays, comments are refused
  const closed = await setup("site", { ...reviewFiles(), "review.js": swap(REVIEW["review.js"], "open: true,", "open: false,") });
  try {
    const r = await closed.req("/_review/comment", json({ name: "A", page: "/", text: "x" }));
    assert.equal(r.status, 403);
    assert.match(((await r.json()) as any).error, /closed/);
  } finally {
    closed.c.cleanup();
  }
});

// ---------- Proposals ----------

const proposalFiles = (proposals?: string) => ({ ...LIB, ...PROPOSAL, ...(proposals ? { "proposals.js": proposals } : {}) });
const signForm = (fields: Record<string, string>) => form(fields);

await test("proposals: a secret link per proposal (made without a request), the proposal and its form, nothing at other addresses", async () => {
  const t = await setup("proposals", proposalFiles());
  try {
    const links = await t.rows("SELECT id, token FROM link");
    assert.equal(links.length, 1, "the founder can read the link before anyone visits");
    assert.equal(links[0].id, "bakery-site");
    assert.match(links[0].token, /^[a-f0-9]{32}$/);
    const page = await t.req("/p/" + links[0].token);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.match(html, /A new website for Bakery De Vries/);
    assert.match(html, /Price: €2,400\.00 excluding VAT/);
    assert.match(html, /Deposit on signing: €720\.00/);
    assert.match(html, /<input type="checkbox" name="agree" value="yes" required>/);
    assert.doesNotMatch(html, /\bchecked\b/, "never ticked in advance");
    assert.match(html, /name="hash" value="[a-f0-9]{64}"/);
    for (const p of ["/", "/p/" + "0".repeat(32), "/p/bakery-site"]) assert.equal((await t.req(p)).status, 404, p);
  } finally {
    t.c.cleanup();
  }
});

await test("proposals: signing stores the name, time, IP hash, browser and the hash of the exact text; once; both get the signed copy; the deposit link shows", async () => {
  const withDeposit = swap(PROPOSAL["proposals.js"], 'link: "" }', 'link: "https://buy.stripe.com/test_deposit" }');
  const t = await setup("proposals", { ...proposalFiles(withDeposit), "openpolsia.json": PROPOSAL["openpolsia.json"] });
  try {
    const [{ token }] = await t.rows("SELECT token FROM link");
    const html = await (await t.req("/p/" + token)).text();
    const hash = html.match(/name="hash" value="([a-f0-9]{64})"/)![1];
    const text = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)![1];
    // Missing name or box: refused; another site: refused; a GET of /sign: back
    assert.equal((await t.req(`/p/${token}/sign`, signForm({ name: "Bram de Vries", hash }))).status, 400);
    assert.equal((await t.req(`/p/${token}/sign`, signForm({ name: " ", agree: "yes", hash }))).status, 400);
    assert.equal((await t.req(`/p/${token}/sign`, { ...signForm({ name: "Bram de Vries", agree: "yes", hash }), origin: "https://evil.example" })).status, 403);
    assert.equal((await t.req(`/p/${token}/sign`)).status, 303);
    // A text other than the one shown: refused
    assert.equal((await t.req(`/p/${token}/sign`, signForm({ name: "Bram de Vries", agree: "yes", hash: "0".repeat(64) }))).status, 409);
    emails.length = 0;
    const signed = await t.req(`/p/${token}/sign`, { ...signForm({ name: "  Bram   de Vries ", agree: "yes", hash }), headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "TestBrowser/1.0" }, ip: "192.0.2.44" });
    assert.equal(signed.status, 303);
    assert.match(signed.headers.get("location") || "", new RegExp(`/p/${token}$`));
    const [s] = await t.rows("SELECT * FROM signature");
    assert.equal(s.name, "Bram de Vries");
    assert.equal(s.user_agent, "TestBrowser/1.0");
    assert.match(s.ip_hash, /^[a-f0-9]{32}$/);
    assert.ok(!JSON.stringify(s).includes("192.0.2.44"), "the IP itself isn't stored");
    assert.equal(s.doc_hash, hash);
    const { createHash } = await import("node:crypto");
    assert.equal(createHash("sha256").update(s.doc, "utf8").digest("hex"), hash, "the hash is the SHA-256 of the signed text");
    assert.equal(s.doc.replace(/&/g, "&#38;").replace(/</g, "&#60;").replace(/>/g, "&#62;"), text, "the text the client saw");
    // Both get the signed copy
    assert.deepEqual(emails.map((e) => e.to), ["bram@bakery.example", "founder@acme.example"]);
    for (const e of emails) {
      assert.equal(e.subject, "Signed: A new website for Bakery De Vries");
      assert.match(e.text, /Scope:\n- Five pages/);
      assert.match(e.text, /Signed by Bram de Vries on \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/);
      assert.ok(e.text.includes("Document SHA-256: " + hash));
      assert.match(e.text, /The deposit: https:\/\/buy\.stripe\.com\/test_deposit/);
    }
    // The page now shows the signed copy and the deposit; signing again changes nothing
    const after = await (await t.req("/p/" + token)).text();
    assert.match(after, /Signed by Bram de Vries on/);
    assert.match(after, /<a href="https:\/\/buy\.stripe\.com\/test_deposit">Pay the deposit of €720\.00<\/a>/);
    assert.doesNotMatch(after, /<form/);
    emails.length = 0;
    assert.equal((await t.req(`/p/${token}/sign`, signForm({ name: "Someone Else", agree: "yes", hash }))).status, 303);
    assert.equal((await t.rows("SELECT name FROM signature"))[0].name, "Bram de Vries");
    assert.equal(emails.length, 0);
  } finally {
    t.c.cleanup();
  }
});

await test("proposals: a signed proposal keeps its text when the file changes; an open one refuses the old hash; an expired one can't be signed; a deposit link that isn't https isn't shown", async () => {
  const t = await setup("proposals", proposalFiles());
  try {
    const [{ token }] = await t.rows("SELECT token FROM link");
    const hash = (await (await t.req("/p/" + token)).text()).match(/name="hash" value="([a-f0-9]{64})"/)![1];
    // The founder changes the price after sending, before the client signs
    const changed = swap(PROPOSAL["proposals.js"], "amount: 240000", "amount: 260000");
    t.c.write("apps/proposals/proposals.js", changed);
    assert.equal((await t.c.apps.deploy({ name: "proposals" }, "acme")).error, undefined);
    assert.equal((await t.rows("SELECT token FROM link"))[0].token, token, "the same link");
    assert.equal((await t.req(`/p/${token}/sign`, signForm({ name: "Bram de Vries", agree: "yes", hash }))).status, 409);
    const fresh = (await (await t.req("/p/" + token)).text()).match(/name="hash" value="([a-f0-9]{64})"/)![1];
    assert.equal((await t.req(`/p/${token}/sign`, signForm({ name: "Bram de Vries", agree: "yes", hash: fresh }))).status, 303);
    // Changed again after signing: the signed text stays
    t.c.write("apps/proposals/proposals.js", swap(changed, "amount: 260000", "amount: 999900"));
    assert.equal((await t.c.apps.deploy({ name: "proposals" }, "acme")).error, undefined);
    const page = await (await t.req("/p/" + token)).text();
    assert.match(page, /€2,600\.00/);
    assert.doesNotMatch(page, /€9,999\.00/);
    assert.doesNotMatch(page, /Pay the deposit/, 'link: "" shows no deposit link');
  } finally {
    t.c.cleanup();
  }
  const expired = await setup("proposals", proposalFiles(swap(swap(PROPOSAL["proposals.js"], 'validUntil: "2027-01-31"', 'validUntil: "2020-01-31"'), 'link: "" }', 'link: "javascript:alert(1)" }')));
  try {
    const [{ token }] = await expired.rows("SELECT token FROM link");
    const html = await (await expired.req("/p/" + token)).text();
    assert.match(html, /This proposal expired on 2020-01-31/);
    assert.doesNotMatch(html, /<form/);
    assert.equal((await expired.req(`/p/${token}/sign`, signForm({ name: "Bram de Vries", agree: "yes", hash: "0".repeat(64) }))).status, 410);
    assert.doesNotMatch(html, /javascript:/);
  } finally {
    expired.c.cleanup();
  }
});

// ---------- The customer portal ----------

const SHOP_INDEX = `import { DurableObject } from "cloudflare:workers";
import { serveFiles } from "./__openpolsia.js";
import { Portal } from "./portal.js";

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS orders (session_id TEXT, email TEXT, product TEXT, amount INTEGER, created_at TEXT)");
    if (!ctx.storage.sql.exec("SELECT 1 FROM orders").toArray().length) {
      ctx.storage.sql.exec("INSERT INTO orders VALUES ('cs_1', 'Ada@Example.com', 'Guide <b>1</b>', 1900, '2026-11-02T10:00:00Z'), ('cs_2', 'bo@example.com', 'Guide 2', 2900, '2026-11-03T10:00:00Z')");
    }
    this.portal = new Portal(ctx.storage.sql, env); // portal
  }

  async fetch(request) {
    const r = await this.portal.handle(request, new URL(request.url)); // portal: /auth/*, /account
    if (r) return r;
    return serveFiles(request);
  }
}
`;

await test("portal: the template's index.js is the two lines the skill says; customers with data get a link, others the same answer and no email", async () => {
  // The skill's index.js, as given, deploys and answers
  const plain = await setup("account", { ...LIB, ...PORTAL, "openpolsia.json": JSON.stringify({ email: true, auth: true }) });
  try {
    assert.equal((await plain.req("/account")).status, 303);
    assert.match(await (await plain.req("/auth/login?next=%2Faccount")).text(), /Sign in to Acme Studio/);
    // An orders table that isn't there: a log line, not a crash
    emails.length = 0;
    assert.equal((await plain.req("/auth/email", form({ email: "ada@example.com" }))).status, 200);
    assert.equal(emails.length, 0);
    assert.ok((await plain.logs()).some((l) => /portal: "Your orders" failed/.test(l)));
  } finally {
    plain.c.cleanup();
  }
  for (const line of ["this.portal = new Portal(ctx.storage.sql, env); // portal", "const r = await this.portal.handle(request, new URL(request.url)); // portal"]) {
    assert.ok(PORTAL["index.js"].includes(line) && SHOP_INDEX.includes(line), line);
  }
  const t = await setup("shop", { ...LIB, "portal.js": PORTAL["portal.js"], "index.js": SHOP_INDEX, "openpolsia.json": JSON.stringify({ email: true, auth: true }) });
  try {
    emails.length = 0;
    await t.req("/auth/email", form({ email: "nobody@example.com" }));
    assert.equal(emails.length, 0, "no orders, no Stripe: no link");
    const cookie = await login(t, "ada@example.com");
    const page = await (await t.req("/account", { cookie })).text();
    assert.match(page, /<h2>Your orders<\/h2><table/);
    assert.match(page, /<td>2026-11-02<\/td><td>Guide &#60;b&#62;1&#60;\/b&#62;<\/td><td>19\.00<\/td><td><a href="\/thanks\?session_id=cs_1">Open<\/a><\/td>/);
    assert.doesNotMatch(page, /Guide 2/, "only this customer's rows");
    assert.doesNotMatch(page, /Invoices/, "no Stripe in this app");
    assert.doesNotMatch(page, /Payment details/);
  } finally {
    t.c.cleanup();
  }
});

await test("portal: Stripe invoices (no drafts, only Stripe's links) and the billing portal for the customer's own Stripe customer; a Stripe customer without orders may log in", async () => {
  const t = await setup("shop", { ...LIB, "portal.js": PORTAL["portal.js"], "index.js": SHOP_INDEX, "openpolsia.json": JSON.stringify({ email: true, auth: true, stripe: true }) }, { stripe: true });
  try {
    customers.push({ id: "cus_cy", email: "cy@example.com" });
    stripeCalls.length = 0;
    const cookie = await login(t, "ada@example.com");
    const page = await (await t.req("/account", { cookie })).text();
    assert.match(page, /<h2>Invoices<\/h2>/);
    assert.match(page, /<td>ACME-0001<\/td><td>€120\.00<\/td><td>paid<\/td><td><a href="https:\/\/invoice\.stripe\.com\/i\/acct_1\/test_1">Open<\/a><\/td>/);
    assert.match(page, /<td>ACME-0002<\/td><td>€50\.00<\/td><td>open<\/td><td><\/td>/, "a link that isn't Stripe's isn't shown");
    assert.doesNotMatch(page, /€9\.99/, "no drafts");
    assert.match(page, /<form method="post" action="\/account\/billing"><button>Payment details and subscriptions<\/button>/);
    assert.ok(stripeCalls.some((c) => c.path === "/v1/customers?limit=10&email=ada%40example.com"));
    assert.ok(stripeCalls.some((c) => c.path === "/v1/invoices?limit=24&customer=cus_ada"));
    const billing = await t.req("/account/billing", { method: "POST", cookie });
    assert.equal(billing.status, 303);
    assert.equal(billing.headers.get("location"), "https://billing.stripe.com/p/session/test_1");
    const call = stripeCalls.find((c) => c.path === "/v1/billing_portal/sessions")!;
    assert.equal(call.body.get("customer"), "cus_ada");
    assert.equal(call.body.get("return_url"), `https://${PREVIEW_HOST("shop")}/account`);
    assert.equal((await t.req("/account/billing", { method: "POST", cookie, origin: "https://evil.example" })).headers.get("location"), `https://${PREVIEW_HOST("shop")}/auth/login?next=%2Faccount`, "another site: not signed in for it");
    assert.equal(stripeCalls.filter((c) => c.path === "/v1/billing_portal/sessions").length, 1, "no billing session for another site's form");
    assert.equal((await t.req("/account/billing", { method: "POST" })).status, 303);
    // A Stripe customer without orders gets a link too
    await login(t, "cy@example.com");
  } finally {
    customers.pop();
    t.c.cleanup();
  }
});

await test("portal on the founder's own Stripe account, shared by their solo companies: another company's customer with the same email is never found, shown or billed; its own is", async () => {
  const t = await setup("shop", { ...LIB, "portal.js": PORTAL["portal.js"], "index.js": SHOP_INDEX, "openpolsia.json": JSON.stringify({ email: true, auth: true, stripe: true }) }, { stripe: true });
  try {
    sharedAs = "co_acme";
    customers[0].metadata = { openpolsia_company: "co_beta" };
    stripeCalls.length = 0;
    const cookie = await login(t, "ada@example.com");
    const page = await (await t.req("/account", { cookie })).text();
    assert.doesNotMatch(page, /<h2>Invoices<\/h2>|Payment details and subscriptions/);
    assert.ok(!stripeCalls.some((c) => c.path.startsWith("/v1/invoices")), "no invoices of another company's customer");
    assert.equal((await t.req("/account/billing", { method: "POST", cookie })).headers.get("location"), `https://${PREVIEW_HOST("shop")}/account`);
    assert.ok(!stripeCalls.some((c) => c.path === "/v1/billing_portal/sessions"), "no billing portal for it");
    customers[0].metadata = { openpolsia_company: "co_acme" };
    assert.match(await (await t.req("/account", { cookie })).text(), /<h2>Invoices<\/h2>/, "its own customer: shown");
  } finally {
    sharedAs = null;
    delete customers[0].metadata;
    t.c.cleanup();
  }
});

// ---------- The monthly report ----------

await test("monthly report: the scheduled task's prompt runs unattended on its company, reads the real numbers, and only proposes a card", () => {
  const text = md("monthly.md");
  const blocks = [...text.matchAll(/```text\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(blocks.length, 1);
  const p = blocks[0];
  assert.match(p, /^You run unattended as a scheduled task/);
  assert.match(p, /^1\. Pass company "<company id>" to every OpenPolsia tool you call in this run, starting with whoami\b/m);
  assert.match(p, /Never sendMail in this run/);
  for (const tool of ["getAnalytics", "socialMedia posts", "stripeStatus", "queryAppDb", "readFile", "requestApproval"]) assert.ok(p.includes(tool), tool);
  // A connected agent can't make an email_reply card (cards.ts): a decision
  // card, and the founder's Claude sends it after the approval
  assert.match(p, /requestApproval kind decision\b/);
  assert.doesNotMatch(text, /email_reply/);
  assert.match(text, /take to, subject and body from the card as `listApprovals` shows them, `decideApproval` approve, then `sendMail` them/);
  assert.match(p, /never estimate/);
  assert.match(text, /cron `7 8 1 \* \*`/);
  assert.match(text, /`sendMail` it to the client only after their yes/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
