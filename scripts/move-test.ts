// Checks for the move to Claude (research/mcp-only.md, step 8):
// node scripts/check.mjs move. The real worker (src/worker.ts) with D1 on
// Node's SQLite and a fake company DO, and the real CompanyDO on Node's
// SQLite with an in-memory storage.
// - /dashboard and every /dashboard/<company>... page: one screen for the
//   signed-in founder (pages/moved.ts): moved to Claude, Add to Claude (the
//   landing page's own link), the Code tab hint, the connected agents with
//   Revoke (names escaped; another user's grant can't be revoked), Billing,
//   Sign out; nothing of a company and no call to its DO. Signed out: to
//   Google, and back to the same address after.
// - Every return address into /dashboard lands somewhere that works:
//   Stripe Checkout and the billing portal (/dashboard?billing=...),
//   Stripe's onboarding return and refresh (/api/company/:id/stripe/onboard
//   -> /dashboard/:id?payments=...), Connect with Cloudflare's expired
//   state (/dashboard?domain_cf=expired); one line each, from a fixed list
//   (nothing from the URL shown). /dashboard/:id/domain stays the domain
//   page (Cloudflare's result, the replace question, the email records and
//   their takeover); another founder's company there goes to /dashboard.
// - "/" is the landing page (public/mcp.html), as /mcp is for browsers;
//   /new (the old "start a company" page) goes to "/"; the public pages
//   don't send anyone to the dashboard to start or chat.
// - The company AI is gone (step 9): the DO has no chat, admin chat,
//   support task, founder email or task retry (404); createCompanyRecord
//   makes a company without setup tasks or routines; the alarm runs the
//   app crons that are due but no task, routine or setup task (no AI slot
//   taken), and its next alarm is the next cron, not a task; ensureInit
//   adds no default routines and drops a queued founder email (it stays in
//   the inbox); a founder's email is stored but starts no chat turn.
// - Where sign-ups come from (signup-source.ts): the first page view sets
//   one cookie (referrer host, search term, landing path, utm values, host;
//   never the full referrer URL), later views don't change it; an MCP
//   client's OAuth start records the client; Google sign-in (Google's side
//   faked) stores it on the new user.
// - Firmkit (brand.ts): firmkit.cc serves the same pages in Firmkit (the
//   landing page, pricing, the moved screen; the same logo), sign-in there
//   comes back there, and a founder who signs up there is a Firmkit user.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { CompanyDO } from "../src/platform/company-do";
import { ADD_TO_CLAUDE_URL, movedNotice, movedPageHTML } from "../src/platform/pages/moved";
import { handleInboundMail, type InboundMail } from "../src/capabilities/email/inbound-mail";
import { firstTouchOf, readFirstTouch, sourceGroup, SOURCE_COOKIE } from "../src/platform/signup-source";
import { createCard } from "../src/platform/cards";
import { BRANDS, brandText } from "../src/platform/brand";
import { landingHTML } from "../src/platform/pages/landing";
import { GUIDE_PAGES } from "../src/platform/pages/guides";
import { forgetPlanPrice, planPriceCheck } from "../src/capabilities/payments/stripe";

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

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0, last_row_id: 0 } })
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => list.map((s) => s._exec()),
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, task_credits INTEGER DEFAULT 50, tasks_used INTEGER DEFAULT 0, subscription_status TEXT DEFAULT 'none',
    stripe_customer_id TEXT, stripe_subscription_id TEXT, subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT, created_at TEXT, deleted_at TEXT);
`);
for (const m of [
  "0008_usage_metrics", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0041_mcp_secret_link", "0042_mcp_sessions", "0022_files", "0027_stripe_connect",
  "0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0026_mail_domain", "0064_mail_domains", "0044_routine_triggers", "0046_signup_source", "0047_brand", "0051_onboarding"
]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
for (const [id, name, email] of [["u1", "Ada <b>Founder</b>", "founder@example.com"], ["u2", "Other", "other@example.com"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, now, now);
}
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', ?)`).run(now);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c2', 'u2', 'Other Co', 'other', 'describe', ?)`).run(now);
const grant = (id: string, user: string, client: string) =>
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, last_used_at) VALUES (?, ?, NULL, 'full', 'cl', ?, ?, ?)`).run(id, user, client, now, "2026-12-05T10:00:00.000Z");
grant("g1", "u1", "Claude <script>alert(1)</script>");
grant("g2", "u2", "Someone else's agent");

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, now, now, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

/** What reached the fake company DO: [company, path] */
const doFetches: [string, string][] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    fetch: async (req: Request) => {
      const path = new URL(req.url).pathname;
      doFetches.push([id, path]);
      if (path === "/apps") return Response.json({ apps: [] });
      if (path === "/emails") return Response.json({ id: "e1" });
      return Response.json({ ok: true });
    }
  })
};
const env: any = {
  DB,
  COMPANY_DO,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  // Connect with Cloudflare is offered (its OAuth client is set)
  CF_OAUTH_CLIENT_ID: "cf-client",
  CF_OAUTH_CLIENT_SECRET: "cf-secret"
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(path.startsWith("http") ? path : ORIGIN + path, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.1");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
// No outside requests in these checks
globalThis.fetch = (async (input: any) => {
  throw new Error("unexpected fetch: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

const founder = await sessionCookie("u1");
const sameSite = { cookie: founder, "sec-fetch-site": "same-origin" };
const page = async (path: string, cookie = founder) => {
  const res = await call(path, { headers: { cookie } });
  return { status: res.status, location: res.headers.get("location"), html: await res.text() };
};
// What "/" serves: public/mcp.html with its shared parts (pages/landing.ts)
const mcpHtml = landingHTML(readFileSync(join(ROOT, "public/mcp.html"), "utf8"));

// ---------- The dashboard: one screen ----------

await test("/dashboard and every /dashboard/<company>... page: the moved screen, nothing of a company, no call to its DO", async () => {
  for (const path of ["/dashboard", "/dashboard/", "/dashboard/c1", "/dashboard/c1/tasks", "/dashboard/c1/documents", "/dashboard/c1/emails", "/dashboard/c2", "/dashboard/nope"]) {
    const before = doFetches.length;
    const p = await page(path);
    assert.equal(p.status, 200, path);
    assert.match(p.html, /<h1>OpenPolsia moved to <em>Claude<\/em><\/h1>/, path);
    assert.ok(!p.html.includes("Acme") && !p.html.includes("Other Co"), `${path}: no company shown`);
    assert.equal(doFetches.length, before, `${path}: no company DO call`);
  }
});

await test("the moved screen: Add to Claude (the landing page's link, new tab), the Code tab hint, agents with Revoke, Billing, Sign out; names escaped", async () => {
  const { html } = await page("/dashboard");
  // The same deep link as the landing page
  assert.ok(mcpHtml.includes(ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")), "public/mcp.html has the same link");
  assert.ok(html.includes(`<a class="cta" href="${ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")}" target="_blank" rel="noopener">`));
  assert.match(html, /Add to Claude<\/a>/);
  assert.match(html, /Then ask Claude in a chat or in the Code tab\./);
  // Connected agents: the founder's only, escaped, with Revoke
  assert.match(html, /<h2>Connected agents<\/h2>/);
  assert.ok(html.includes("Claude &lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>alert(1)"));
  assert.ok(!html.includes("Someone else"), "another user's agent isn't listed");
  assert.match(html, /data-grant="g1" onclick="revoke\(this\)">Revoke<\/button>/);
  assert.match(html, /used 2026-12-05/);
  assert.match(html, /fetch\('\/api\/mcp\/grants\/' \+ encodeURIComponent\(id\) \+ '\/revoke'/);
  // Billing (Stripe's portal) and sign out
  assert.match(html, /onclick="billing\(this\)">Billing<\/a>/);
  assert.match(html, /fetch\('\/api\/billing\/portal', \{ method: 'POST'/);
  assert.match(html, /onclick="signOut\(\)">Sign out<\/a>/);
  assert.match(html, /fetch\('\/api\/auth\/sign-out'/);
  // The founder's name, escaped; no intro paragraphs
  assert.ok(html.includes("Ada &lt;b&gt;Founder&lt;/b&gt;"));
  assert.equal((html.match(/<p[ >]/g) || []).length, 0, "no paragraphs without a notice");
  // Its script parses
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(js);
  // With no agents: one short line
  assert.match(movedPageHTML({ user: "x", grants: [] }), /<li class="none">None yet\.<\/li>/);
});

await test("Revoke from the moved screen: the founder's own grant only (same-site writes)", async () => {
  assert.equal((await call("/api/mcp/grants/g2/revoke", { method: "POST", headers: sameSite })).status, 404, "another user's grant");
  assert.equal((await call("/api/mcp/grants/g1/revoke", { method: "POST", headers: { cookie: founder, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call("/api/mcp/grants/g1/revoke", { method: "POST", headers: sameSite })).status, 200);
  assert.ok(q(`SELECT revoked_at FROM mcp_grant WHERE id = 'g1'`)[0].revoked_at);
  assert.equal(q(`SELECT revoked_at FROM mcp_grant WHERE id = 'g2'`)[0].revoked_at, null);
  const { html } = await page("/dashboard");
  assert.match(html, /<li class="none">None yet\.<\/li>/);
});

await test("signed out: /dashboard pages go to Google sign-in, which comes back to the same address (query kept)", async () => {
  for (const path of ["/dashboard", "/dashboard/c1?payments=connected", "/dashboard/c1/domain?app=site&domain_cf=done"]) {
    const before = q(`SELECT value FROM verification`).length;
    const res = await call(path);
    assert.equal(res.status, 302, path);
    assert.match(String(res.headers.get("location")), /^https:\/\/accounts\.google\.com\//, path);
    const rows = q(`SELECT value FROM verification`);
    assert.equal(rows.length, before + 1, "one sign-in state");
    assert.ok(String(rows[rows.length - 1].value).includes(JSON.stringify(path).slice(1, -1)), `${path}: the state keeps where to come back to`);
  }
});

// ---------- Return addresses into /dashboard ----------

await test("Stripe Checkout and the billing portal come back to /dashboard; the moved screen says what happened in one line", async () => {
  // The return address of both (the portal in worker.ts, the billing tool in mcp-account.ts)
  const workerSrc = readFileSync(join(ROOT, "src/worker.ts"), "utf8");
  const accountSrc = readFileSync(join(ROOT, "src/mcp/mcp-account.ts"), "utf8");
  const stripeSrc = readFileSync(join(ROOT, "src/capabilities/payments/stripe.ts"), "utf8");
  assert.match(workerSrc, /const returnUrl = url\.origin \+ "\/dashboard";/);
  assert.match(accountSrc, /const returnUrl = state\.origin \+ "\/dashboard";/);
  assert.match(stripeSrc, /success_url: `\$\{returnUrl\}\?billing=success`/);
  assert.match(stripeSrc, /cancel_url: `\$\{returnUrl\}\?billing=cancelled`/);
  const ok = await page("/dashboard?billing=success");
  assert.equal(ok.status, 200);
  assert.match(ok.html, /<p class="notice">Subscribed\. Thank you\.<\/p>/);
  assert.match((await page("/dashboard?billing=cancelled")).html, /<p class="notice">Checkout cancelled\. Nothing was charged\.<\/p>/);
  // The portal's return: no notice
  assert.ok(!(await page("/dashboard")).html.includes('class="notice"'));
});

await test("Stripe's onboarding return and refresh (/api/company/:id/stripe/onboard): back to /dashboard/:id, which is the moved screen with its line", async () => {
  const res = await call("/api/company/c1/stripe/onboard", { headers: { cookie: founder } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), ORIGIN + "/dashboard/c1");
  assert.equal((await page("/dashboard/c1")).status, 200);
  assert.match((await page("/dashboard/c1?payments=connected")).html, /<p class="notice">Stripe: live payments are set up\.<\/p>/);
  assert.match((await page("/dashboard/c1?payments=error")).html, /<p class="notice">Stripe's verification didn't open\. Ask Claude to run setupPayments again\.<\/p>/);
  // Another founder's company: not theirs to onboard
  assert.equal((await call("/api/company/c2/stripe/onboard", { headers: { cookie: founder } })).status, 404);
  // Signed out (the onboarding reminder's link): on to Google's sign-in, back here after; a POST stays 401
  const out = await call("/api/company/c1/stripe/onboard");
  assert.equal(out.status, 302);
  assert.equal(new URL(out.headers.get("location") || "").hostname, "accounts.google.com");
  assert.equal((await call("/api/company/c1/stripe/onboard", { method: "POST", body: "{}" })).status, 401);
});

await test("Connect with Cloudflare: an expired or unknown state comes back to /dashboard?domain_cf=expired, which says so", async () => {
  const res = await call("/api/domains/cloudflare/callback?state=unknown&code=x", { headers: { cookie: founder } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), ORIGIN + "/dashboard?domain_cf=expired");
  assert.match((await page("/dashboard?domain_cf=expired")).html, /<p class="notice">That Cloudflare link expired\. Ask Claude for a new one\.<\/p>/);
  assert.match((await page("/dashboard?domain_cf=failed")).html, /<p class="notice">Connect with Cloudflare didn't finish\. Ask Claude for a new link\.<\/p>/);
  // Signed out on Connect with Cloudflare's start: sign in, then back to the same start (its query kept)
  const before = q(`SELECT value FROM verification`).length;
  const out = await call("/api/domains/cloudflare/start?company=c1&app=site&env=production");
  assert.match(String(out.headers.get("location")), /^https:\/\/accounts\.google\.com\//);
  const rows = q(`SELECT value FROM verification`);
  assert.equal(rows.length, before + 1);
  assert.ok(String(rows.at(-1).value).includes("/api/domains/cloudflare/start?company=c1&app=site&env=production"), "the state keeps the start's address");
  // ... and signed out at Cloudflare's callback: to the dashboard (sign-in there)
  const cb = await call("/api/domains/cloudflare/callback?state=x&code=y");
  assert.equal(cb.headers.get("location"), ORIGIN + "/dashboard");
});

await test("notices come from a fixed list: nothing from the URL is shown", async () => {
  const { html } = await page("/dashboard?billing=%3Cscript%3Ex%3C%2Fscript%3E&payments=%22%3E%3Cimg");
  assert.ok(!html.includes('class="notice"'), "unknown values: no line");
  assert.ok(!html.includes("<script>x") && !html.includes("<img"));
  assert.equal(movedNotice(new URLSearchParams("domain_cf=%3Cb%3E")), "Connect with Cloudflare didn't finish. Ask Claude for a new link.");
  assert.equal(movedNotice(new URLSearchParams("")), null);
});

await test("/dashboard/:id/domain stays the domain page: Cloudflare's result and the replace question, email on the domain and its takeover", async () => {
  // Back from Cloudflare with a waiting question (state): the page and its script, which asks /pending
  const back = await page("/dashboard/c1/domain?app=site&env=production&domain_cf=ask&state=s123");
  assert.equal(back.status, 200);
  assert.match(back.html, /<div class="page-title">Your own domain<\/div>/);
  assert.ok(back.html.includes("/api/domains/cloudflare/pending?state="), "the replace question is asked from the page");
  assert.ok(back.html.includes("q.get('domain_cf')"), "the result is read from the address");
  // The website's page has the email section (mail_cf results land here)
  assert.match(back.html, /Email from hello@yourdomain/);
  // The email records' takeover link (setupMailDomain over MCP) comes back here
  const claim = await call("/api/domains/cloudflare/mail-claim?company=c1&domain=example.com&local=hello", { headers: { cookie: founder } });
  assert.equal(claim.status, 302);
  const to = new URL(String(claim.headers.get("location")));
  assert.equal(to.pathname, "/dashboard/c1/domain");
  assert.equal(to.searchParams.get("app"), "site");
  assert.ok(to.searchParams.get("mail_cf"));
  assert.equal((await page(to.pathname + to.search)).status, 200);
  // An unknown app: back to /dashboard/:id (the moved screen)
  const unknown = await page("/dashboard/c1/domain?app=nope");
  assert.equal(unknown.location, ORIGIN + "/dashboard/c1");
  // Another founder's company: to /dashboard, nothing of it shown
  const other = await page("/dashboard/c2/domain?app=site");
  assert.equal(other.status, 302);
  assert.equal(other.location, ORIGIN + "/dashboard");
});

// ---------- "/" and the public pages ----------

await test('"/" is the landing page (public/mcp.html), /mcp too for browsers; /new goes to "/"', async () => {
  const home = await call("/");
  assert.equal(home.status, 200);
  assert.equal(await home.text(), mcpHtml);
  const mcp = await call("/mcp", { headers: { accept: "text/html" } });
  assert.equal(mcp.status, 200);
  assert.equal(await mcp.text(), mcpHtml);
  for (const path of ["/new", "/new.html"]) {
    const res = await call(path);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), ORIGIN + "/");
  }
  // Its sign-in link: the moved screen
  assert.ok(mcpHtml.includes('<a href="/dashboard">Sign in</a>'));
});

await test("the public pages (docs too): no start or chat on the dashboard, no AI credits; pricing has the flat fee, big volume and the subscription", async () => {
  for (const name of ["", "pricing", "terms", "privacy", "docs"]) {
    const res = await call("/" + name);
    assert.equal(res.status, 200, name);
    const html = await res.text();
    assert.ok(html.length > 500, name);
    assert.ok(!/href="\/new"/.test(html), `${name}: no link to the old start page`);
    assert.ok(!/href="\/about"/.test(html), `${name}: no link to the About page`);
  }
  // Merging and deploying this changes nothing customers see until the switch: in the
  // pre-switch configuration (FEE_FLAT_FROM unset, STRIPE_TAX unset, STRIPE_PRICE_COMPANY the $50
  // price), every public page says what it said before: $50, $50 of use included, the brackets
  const saved = { key: env.STRIPE_SECRET_KEY, price: env.STRIPE_PRICE_COMPANY, flat: env.FEE_FLAT_FROM, tax: env.STRIPE_TAX };
  env.STRIPE_SECRET_KEY = "sk_test_pre_switch";
  env.STRIPE_PRICE_COMPANY = "price_company50";
  forgetPlanPrice();
  await planPriceCheck(env, async (id: string) => ({ id, currency: "usd", unit_amount: 5000, recurring: { interval: "month", interval_count: 1 }, tax_behavior: null }) as any);
  try {
    const paths = ["/", "/pricing", "/terms", "/privacy", "/docs", ...Object.keys(GUIDE_PAGES)];
    for (const path of paths) {
      for (const host of ["openpolsia.com", "firmkit.cc"]) {
        const res = await call(`https://${host}${path}`);
        assert.equal(res.status, 200, `${host}${path}`);
        const html = await res.text();
        // The brand comes from the hostname (worker.ts): Firmkit's pages are Firmkit's
        if (host === "firmkit.cc" && path === "/pricing") assert.ok(/Firmkit/.test(html) && !/Open Polsia/.test(html), "firmkit.cc renders in Firmkit's brand");
        const at = `${host}${path}`;
        assert.ok(!html.includes("{{") && !html.includes("<!--if:"), `${at}: no marker left`);
        // /capabilities quotes other products' prices (Vercel Pro is $20); our own are checked on the other pages
        if (path !== "/capabilities") assert.ok(!/\$20\b|US\$20/.test(html), `${at}: no $20`);
        assert.ok(!/\$10 (a month )?(of apps|included)|\$10 a month included/.test(html), `${at}: no $10 included`);
        assert.ok(!/10% of each|flat 10%|at least €0\.30|Talk to us for a lower rate/.test(html), `${at}: no flat fee`);
        assert.ok(!/excl\. VAT|reverse charge|plus VAT where applicable/.test(html), `${at}: no VAT`);
      }
    }
    const pricing = await (await call("/pricing")).text();
    assert.match(pricing, /<meta name="description" content="Open Polsia pricing: start free, or US\$50 per month per company with a 3-day free trial\." \/>/);
    assert.match(pricing, /<div class="price">\$50 <small>per company \/ month<\/small><\/div>/);
    assert.match(pricing, /<li>Payments with Stripe in your apps<\/li>/);
    assert.match(pricing, /Apps' use: \$50 a month included per company, then from your prepaid wallet/);
    assert.match(pricing, /Each company on the Company plan includes \$50 of it a month\./);
    assert.match(pricing, /topped up with your card \(\$10 to \$1,000 at a time, or automatically/);
    assert.match(pricing, /Stripe charges US\$50 per company per month to your card, starting when the trial ends/);
    assert.match(pricing, /Each company is US\$50 per month\./);
    assert.match(pricing, /<dd>A fee by your company's revenue in a calendar month: 20% of the first €100, 10% up to €1,000, 7\.5% up to €10,000 and 5% above\. €150 in a month costs €25\./);
    assert.match(pricing, /<dt>Which currency\?<\/dt>\s*<dd>All prices are in US dollars\. The fee on sales is counted in euros\.<\/dd>/);
    const terms = await (await call("/terms")).text();
    assert.match(terms, /<strong>Our fee<\/strong> goes by each company's revenue in a calendar month \(UTC\), counted like tax\s+brackets/);
    assert.match(terms, /Each company on the Company plan includes an amount of app usage a month, at our provider's list/);
    assert.ok(!/VAT/.test(terms.split("<h3>10. Subscription</h3>")[1].split("<h3>11")[0]), "no VAT paragraph");
    const docs = await (await call("/docs")).text();
    assert.match(docs, /Prepaid credit for apps' use above the \$50 a month each paid company includes/);
    for (const [path, re] of [
      ["/payments", /By monthly revenue: 20% of the first €100, 10% up to €1,000, 7\.5% up to €10,000, 5% above; Stripe's fees included/],
      ["/website", /\$50 of apps' use a month included/],
      ["/vs/polsia", /Free plan; Company plan US\$50 per company per month/],
      ["/vs/polsia", /By monthly revenue: 20% of the first €100, 10% up to €1,000, 7\.5% up to €10,000, 5% above\. Stripe's fees included/],
      ["/claude", /The Company plan \(US\$50 per company per month\) adds apps with code/]
    ] as [string, RegExp][]) {
      assert.ok(GUIDE_PAGES[path], `${path} is a page`);
      assert.match(await (await call(path)).text(), re, path);
    }
  } finally {
    env.STRIPE_SECRET_KEY = saved.key;
    env.STRIPE_PRICE_COMPANY = saved.price;
    env.FEE_FLAT_FROM = saved.flat;
    env.STRIPE_TAX = saved.tax;
    forgetPlanPrice();
  }
  // Without the price (Stripe never read): no amount at all, never a guess
  const pricing = await (await call("/pricing")).text();
  assert.ok(!/\$20\b|\$50 <small>/.test(pricing) && !pricing.includes("{{"));
  assert.match(pricing, /<div class="price"><small>per company \/ month, shown at checkout<\/small><\/div>/);
  assert.ok(!/credit/i.test(pricing), "no AI credits");
  assert.ok(!/AI employee|chat with/i.test(pricing), "no company AI");
  assert.ok(!pricing.includes('href="/dashboard">Start'), "no trial button on the dashboard");
  assert.match(pricing, /3-day free trial/);
  assert.match(pricing, /up to \$1 a month/);
  // The landing page and pricing: the same GitHub pill in the menu
  const pill = (html: string) => html.match(/<a class="gh"[\s\S]*?<\/a>/)?.[0];
  assert.ok(pill(mcpHtml)?.includes('href="https://github.com/janwilmake/openpolsia"') && pill(mcpHtml)!.includes('id="gh-stars"'));
  assert.equal(pill(pricing), pill(mcpHtml));
  for (const html of [mcpHtml, pricing]) assert.ok(html.includes('fetch("/api/github-stars")'));
});

await test("/about: gone, a 301 to the landing page", async () => {
  for (const path of ["/about", "/about.html"]) {
    const res = await call(path);
    assert.equal(res.status, 301, path);
    assert.equal(res.headers.get("location"), ORIGIN + "/");
  }
});

await test("/api/github-stars: the repo's star count from GitHub as the worker, kept an hour; null when GitHub fails", async () => {
  const realFetch = globalThis.fetch;
  const asked: { url: string; ua: string | null; ip: string | null }[] = [];
  try {
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const req = new Request(input, init);
      asked.push({ url: req.url, ua: req.headers.get("user-agent"), ip: req.headers.get("cf-connecting-ip") });
      return Response.json({ stargazers_count: 1234 });
    }) as typeof fetch;
    const res = await call("/api/github-stars");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { stars: 1234 });
    assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
    assert.deepEqual(asked, [{ url: "https://api.github.com/repos/janwilmake/openpolsia", ua: "openpolsia", ip: null }]);

    globalThis.fetch = (async () => new Response("rate limited", { status: 403 })) as typeof fetch;
    const failed = await call("/api/github-stars");
    assert.equal(failed.status, 200);
    assert.deepEqual(await failed.json(), { stars: null });
    assert.equal(failed.headers.get("cache-control"), "public, max-age=300");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// A stand-in for caches.default (Node has none): the second visitor gets the
// first one's answer, and GitHub is asked once
await test("/api/github-stars: from the cache when it holds the answer", async () => {
  const realFetch = globalThis.fetch;
  const store = new Map<string, Response>();
  (globalThis as any).caches = {
    default: {
      match: async (req: Request) => store.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => void store.set(req.url, res)
    }
  };
  let asked = 0;
  try {
    globalThis.fetch = (async () => (asked++, Response.json({ stargazers_count: 7 }))) as typeof fetch;
    assert.deepEqual(await (await call("/api/github-stars")).json(), { stars: 7 });
    assert.deepEqual(await (await call("/api/github-stars?x=1")).json(), { stars: 7 });
    assert.equal(asked, 1);
    assert.deepEqual([...store.keys()], [ORIGIN + "/api/github-stars"]);
  } finally {
    globalThis.fetch = realFetch;
    delete (globalThis as any).caches;
  }
});

await test("the dashboard's company routes are gone: /api/companies, activate, delete, the DO proxy, billing checkout (404)", async () => {
  const before = doFetches.length;
  const json = { ...sameSite, "content-type": "application/json" };
  for (const [method, path, body] of [
    ["POST", "/api/companies", { method: "describe", sourceInput: "Socks" }],
    ["GET", "/api/companies", undefined],
    ["POST", "/api/companies/c1/activate", {}],
    ["DELETE", "/api/companies/c1", undefined],
    ["GET", "/api/company/c1/data", undefined],
    ["POST", "/api/company/c1/emails/send", { to: "a@example.com", subject: "s", body: "b" }],
    ["GET", "/api/company/c1/files/a.txt", undefined],
    ["POST", "/api/company/c1/mcp/grants/g1/revoke", {}],
    ["POST", "/api/billing/checkout", { quantity: 1 }],
    ["POST", "/api/billing/update-quantity", { quantity: 2 }]
  ] as [string, string, unknown][]) {
    const res = await call(path, { method, headers: json, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  assert.equal(doFetches.length, before, "no call to a company DO");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company" WHERE id = 'c1'`)[0].n, 1, "nothing deleted");
});

// ---------- The company AI is gone: the company DO ----------

function doStorage() {
  const kv = new Map<string, any>();
  let alarm: number | null = null;
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(qs: string, ...a: any[]) {
      const sel = /^\s*(SELECT|WITH|PRAGMA)/i.test(qs);
      if (!sel && !a.length) {
        db.exec(qs);
        return Object.assign([], { toArray: () => [], one: () => undefined, rowsWritten: 0 });
      }
      const st = db.prepare(qs);
      // (RETURNING: rows from a write)
      const returning = /\bRETURNING\b/i.test(qs);
      let written = 0;
      const rows = sel || returning ? (st.all(...a) as any[]).map((r) => ({ ...r })) : ((written = Number(st.run(...a).changes)), []);
      if (returning) written = rows.length;
      return Object.assign(rows, { toArray: () => rows, one: () => rows[0], rowsWritten: written });
    }
  };
  return {
    kv,
    sql,
    alarms: [] as number[],
    get: async (k: string) => structuredClone(kv.get(k)),
    put: async (k: any, v?: any) => {
      if (typeof k === "string") kv.set(k, structuredClone(v));
      else for (const [x, y] of Object.entries(k)) kv.set(x, structuredClone(y));
    },
    delete: async (k: string) => kv.delete(k),
    deleteAll: async () => kv.clear(),
    getAlarm: async () => alarm,
    setAlarm(t: number) {
      this.alarms.push(t);
      alarm = t;
      return Promise.resolve();
    },
    clearAlarm: () => void (alarm = null)
  };
}
/** The real CompanyDO on this storage; its apps a stub that counts crons */
function makeDO(st: ReturnType<typeof doStorage>, nextCron: number | null = null, withApps = false) {
  const d: any = new (class extends (CompanyDO as any) {
    constructor() {
      super();
    }
  } as any)();
  const waits: Promise<unknown>[] = [];
  d.ctx = { storage: st, waitUntil: (p: Promise<unknown>) => waits.push(p), id: { toString: () => "x" } };
  d.env = { DB };
  d.notifySSE = () => {};
  const runs = { crons: 0 };
  d._apps = {
    nextCronAt: () => nextCron,
    startDueCrons: async () => {
      runs.crons++;
      return { tick: "ok", done: Promise.resolve() };
    },
    flushLogs: () => {},
    sweepRetiredFacets: () => {},
    mirrorUsageNow: async () => {},
    stopObjects: async () => {},
    resumeCrons: () => {},
    hasApps: () => withApps,
    // (deciding a card)
    cardActions: () => ({}),
    ownDomains: async () => ({}),
    knownOwnDomains: () => ({}),
    stripe: {},
    // No newsletter being sent (newsletter.ts)
    newsletter: { tick: async () => {}, nextAt: () => null }
  };
  return { d, runs, waits };
}
const sqlRows = (st: ReturnType<typeof doStorage>, qs: string, ...a: any[]) => [...st.sql.exec(qs, ...a)] as any[];
const doReq = (d: any, path: string, method = "POST", body: unknown = {}) =>
  d.fetch(new Request("https://do" + path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) }));

await test("the company DO: no chat, admin chat turns, support tasks, founder emails or task retries (404); nothing is stored", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "c1", companyName: "Acme", companySlug: "acme" });
  const rowsBefore = sqlRows(st, "SELECT COUNT(*) AS n FROM chat_message")[0].n;
  for (const [path, body] of [
    ["/chat/stream", { content: "Build me a page" }],
    ["/chat", { content: "hi" }],
    ["/admin/chat", { message: "check the apps", mode: "read" }],
    ["/tasks", { title: "Support: look at the site" }],
    ["/inbound/founder-email", { content: "Please add a page", subject: "Page" }],
    ["/tasks/t1/retry", {}]
  ] as [string, unknown][]) {
    const res = await doReq(d, path, "POST", body);
    assert.equal(res.status, 404, path);
  }
  assert.equal(sqlRows(st, "SELECT COUNT(*) AS n FROM chat_message")[0].n, rowsBefore, "no chat rows");
  assert.deepEqual(sqlRows(st, "SELECT id FROM task"), [], "no task");
  assert.equal(st.kv.get("founderEmailQueue"), undefined, "no queued email");
});

await test("the company DO's /init: no setup tasks and no routines; a restart adds none", async () => {
  const st = doStorage();
  const res = await doReq(makeDO(st).d, "/init", "POST", { method: "surprise", companyId: "n1", companyName: "New", companySlug: "new-n1", userEmail: "founder@example.com" });
  assert.deepEqual(await res.json(), { ok: true, tasks_created: 0 });
  assert.deepEqual(sqlRows(st, "SELECT title FROM task"), []);
  assert.equal(st.kv.get("companySlug"), "new-n1");
  await makeDO(st).d.ensureInit();
  assert.deepEqual(sqlRows(st, "SELECT title FROM task"), [], "none after a restart");
});

/** An existing company from before the move: a setup task, a due
 *  routine, a founder's own weekly task, a queued founder email, and
 *  storage without the routine flags (ensureInit would add them). */
async function oldCompany() {
  const st = doStorage();
  const { d } = makeDO(st);
  await d.ensureInit(); // the tables
  await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "founder@example.com" });
  const past = new Date(Date.now() - 3600_000).toISOString();
  st.sql.exec("INSERT INTO task (id, title, description, status, setup, created_at) VALUES ('s1', 'Build the company landing page', '', 'todo', 1, ?)", past);
  st.sql.exec("INSERT INTO task (id, title, description, status, recurrence, next_run_at, routine, created_at) VALUES ('r1', 'Weekly update', '', 'todo', 'weekly', ?, 'weekly_update', ?)", past, past);
  st.sql.exec("INSERT INTO task (id, title, description, status, recurrence, next_run_at, created_at) VALUES ('f1', 'My weekly post', '', 'todo', 'weekly', ?, ?)", new Date(Date.now() + 3600_000).toISOString(), past);
  await st.put("founderEmailQueue", [{ id: "q1", runId: "r", b: { content: "hi", subject: "s" }, tries: 0 }]);
  return st;
}

await test("the alarm: the due app crons run, no task, routine or setup task does (no AI slot), and the next alarm is the next cron", async () => {
  const st = await oldCompany();
  const cronAt = Date.now() + 10 * 60_000;
  const { d, runs, waits } = makeDO(st, cronAt);
  st.clearAlarm();
  st.alarms.length = 0;
  // D1 is asked nothing about plans or AI slots (taskAlarm would)
  const prepared: string[] = [];
  d.env = { DB: { prepare: (qs: string) => (prepared.push(qs), DB.prepare(qs)), batch: DB.batch } };
  await d.alarm();
  await Promise.all(waits);
  assert.equal(runs.crons, 1, "the due crons ran");
  assert.ok(!prepared.some((s) => /ai_slot|user_billing/.test(s)), "no AI slot, no credit check");
  assert.deepEqual(sqlRows(st, "SELECT id, status FROM task ORDER BY id"), [
    { id: "f1", status: "todo" },
    { id: "r1", status: "todo" },
    { id: "s1", status: "todo" }
  ]);
  assert.equal(await st.getAlarm(), cronAt, "the next alarm: the next cron");
  assert.ok(!st.alarms.some((t) => t < cronAt), "no alarm for a task: " + JSON.stringify(st.alarms));
  // A new instance (a restart): still no alarm for the due tasks
  st.clearAlarm();
  st.alarms.length = 0;
  await makeDO(st, null).d.ensureInit();
  assert.deepEqual(st.alarms, [], "no alarm at all without crons");
});

await test("a card the founder decides (decideCard over MCP, founderCard): no follow-up task for the company AI; the follow-up comes back in the answer", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "c1", companyName: "Acme", companySlug: "acme" });
  const made = createCard(st.sql, "acme", { kind: "decision", title: "Which price?", body: "$10 or $20" }) as any;
  const id = made.card?.id ?? made.id;
  assert.ok(id, JSON.stringify(made));
  const res = await d.mcpFounderCard({ id: "c1", slug: "acme", name: "Acme" }, id, "decide", { action: "approve", answer: "$20" });
  const out = res.body as any;
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.card.status, "approved");
  assert.equal((await doReq(d, `/cards/${id}/decide`, "POST", { action: "approve" })).status, 404, "the dashboard's route is gone");
  assert.deepEqual(sqlRows(st, "SELECT id FROM task"), [], "no task");
  assert.equal(out.followUp?.answer, "$20", "the follow-up is in the answer");
});

await test("upkeep: a company with apps but no crons or trash still gets its alarm within a day (usage to D1, retired databases); one without apps none", async () => {
  const DAY = 24 * 3600_000;
  // A restart (ensureInit) of a company with an app
  const st = doStorage();
  const t0 = Date.now();
  await makeDO(st, null, true).d.ensureInit();
  const at = await st.getAlarm();
  assert.ok(at !== null && at >= t0 + DAY - 5000 && at <= Date.now() + DAY, "about a day away: " + at);
  // The alarm: upkeep runs (logs, retired databases, usage), and it comes back in a day
  const { d, waits } = makeDO(st, null, true);
  let swept = 0;
  let mirrored = 0;
  d._apps.sweepRetiredFacets = () => void swept++;
  d._apps.mirrorUsageNow = async () => void mirrored++;
  st.clearAlarm();
  await d.alarm();
  await Promise.all(waits);
  assert.equal(swept, 1);
  assert.equal(mirrored, 1);
  const next = await st.getAlarm();
  assert.ok(next !== null && next > Date.now() + DAY - 5000 && next <= Date.now() + DAY, "again in a day: " + next);
  // A cron sooner than that: the cron's time (upkeep never moves an earlier alarm)
  const soon = Date.now() + 60_000;
  st.clearAlarm();
  await makeDO(st, soon, true).d.alarm();
  assert.equal(await st.getAlarm(), soon);
  // ensureAlarm (a task or the trash changed) keeps it at most a day away too
  st.clearAlarm();
  const e = makeDO(st, null, true).d;
  await e.ensureInit();
  st.clearAlarm();
  await e.ensureAlarm();
  const ea = await st.getAlarm();
  assert.ok(ea !== null && ea <= Date.now() + DAY);
  // No apps: no alarm
  const none = doStorage();
  await makeDO(none, null, false).d.ensureInit();
  assert.equal(await none.getAlarm(), null);
});

await test("ensureInit after the move: no default routines added, the queued founder email dropped (it is in the inbox)", async () => {
  const st = await oldCompany();
  await makeDO(st).d.ensureInit();
  assert.deepEqual(sqlRows(st, "SELECT routine FROM task WHERE routine IS NOT NULL").map((r) => r.routine), ["weekly_update"], "only the one it had");
  assert.equal(st.kv.get("weeklyRoutineAdded"), undefined);
  assert.equal(st.kv.get("growthRoutineAdded"), undefined);
  assert.equal(st.kv.get("founderEmailQueue"), undefined);
});

// ---------- Inbound email ----------

await test("a founder's email: stored in the inbox, no chat turn (no /inbound/founder-email)", async () => {
  const calls: string[] = [];
  const stub = { fetch: async (r: Request) => (calls.push(new URL(r.url).pathname), Response.json({ id: "e1" })) };
  const mailEnv = { DB, COMPANY_DO: { idFromName: (n: string) => n, get: () => stub } } as any;
  const headers = new Headers({ from: "founder@example.com" });
  const mail: InboundMail = {
    from: "founder@example.com",
    fromHeaders: ["founder@example.com"],
    envelopeFrom: "founder@example.com",
    to: "acme@openpolsia.app",
    subject: "Add a page",
    text: "Please add a pricing page.",
    headers,
    messageId: "<m1@example.com>",
    references: "",
    // DMARC pass for the founder's domain, as Resend reports it
    authentication: { dmarc: "pass" },
    resendFrom: "founder@example.com"
  };
  const out = await handleInboundMail(mailEnv, { id: "c1", slug: "acme", user_id: "u1" }, mail);
  assert.equal(out.fromFounder, true, "it passed the founder check");
  assert.deepEqual(calls, ["/emails"], "stored, nothing else");
  // (The founder_email routine fires: mail-domain-test.ts)
});

await test("the MCP instructions and sendMessage don't point the founder at the company chat (there is none)", () => {
  const mcpSrc = readFileSync(join(ROOT, "src/mcp/mcp.ts"), "utf8");
  assert.ok(!/shows as a line in the company|company chat, so the founder/.test(mcpSrc));
  assert.match(mcpSrc, /recorded, with who made it, in the company's activity \(members activity\), which the founder doesn't read on their own: tell the founder yourself what you changed/);
  const op = readFileSync(join(ROOT, "src/mcp/tools/company.ts"), "utf8");
  assert.match(op, /description: "Keep a note in the company's internal log \(for OpenPolsia support; the founder doesn't see it\)/);
});

// ---------- Where sign-ups come from (signup-source.ts) ----------

/** The Set-Cookie of the first-visit cookie, or null */
const sourceSetCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith(SOURCE_COOKIE + "=")) ?? null;
const touchOf = (res: Response) => readFirstTouch(sourceSetCookie(res)?.split(";")[0])!;
/** Cookies of `res` merged into a Cookie header (new values win) */
function jar(cookie: string, res: Response): string {
  const m = new Map<string, string>();
  for (const part of [...cookie.split(";"), ...res.headers.getSetCookie().map((c) => c.split(";")[0])]) {
    const i = part.indexOf("=");
    if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return [...m].map(([k, v]) => `${k}=${v}`).join("; ");
}
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** Google's side of a sign-in, faked: from the redirect to Google, the
 *  callback with a code; Google's token endpoint answers an id token. The
 *  new user's id. */
async function googleSignUp(toGoogle: Response, cookie: string, email: string, site = ""): Promise<string> {
  const loc = new URL(toGoogle.headers.get("location") || "");
  assert.equal(loc.hostname, "accounts.google.com", "on to Google");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (String(u).startsWith("https://oauth2.googleapis.com/token")) {
      const now = Math.floor(Date.now() / 1000);
      const idToken = `${b64u({ alg: "RS256", kid: "k" })}.${b64u({ iss: "https://accounts.google.com", aud: "google-client", sub: "g-" + email, email, email_verified: true, name: email, iat: now, exp: now + 3600 })}.sig`;
      return Response.json({ access_token: "at", id_token: idToken, expires_in: 3600, token_type: "Bearer", scope: "openid email profile" });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const cb = await call(`${site}/api/auth/callback/google?code=good&state=${encodeURIComponent(loc.searchParams.get("state") || "")}`, { headers: { cookie: jar(cookie, toGoogle) } });
    assert.equal(cb.status, 302, "the callback signs in");
    assert.ok(!(cb.headers.get("location") || "").includes("error"), "no error: " + cb.headers.get("location"));
  } finally {
    globalThis.fetch = realFetch;
  }
  const row = q(`SELECT id FROM "user" WHERE email = ?`, email)[0];
  assert.ok(row, "the user was made");
  return row.id;
}
const sourceOf = (userId: string) => q(`SELECT * FROM signup_source WHERE user_id = ?`, userId)[0];

await test("first visit: one cookie (30 days, HttpOnly, SameSite=Lax) with the referrer's host and search term, landing path, utm values and host; no full referrer URL", async () => {
  const res = await call("/?utm_source=newsletter&utm_medium=email&utm_campaign=" + "x".repeat(150) + "&other=1", {
    headers: { referer: "https://www.google.com/search?q=polsia+alternative&client=firefox&secret=abc" }
  });
  assert.equal(res.status, 200);
  const set = sourceSetCookie(res);
  assert.ok(set, "the cookie is set");
  assert.match(set!, /; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure$/);
  const t = touchOf(res);
  assert.equal(t.r, "google.com");
  assert.equal(t.q, "polsia alternative");
  assert.equal(t.p, "/");
  assert.equal(t.h, "openpolsia.com");
  assert.deepEqual([t.us, t.um, t.uc?.length], ["newsletter", "email", 100]);
  const all = JSON.stringify(t);
  assert.ok(!all.includes("search") && !all.includes("secret") && !all.includes("firefox") && !all.includes("other"), "no full referrer URL, no other query");
  // The other landing pages, and the host the request came to (not a fixed one)
  for (const path of ["/pricing", "/privacy", "/terms"]) assert.ok(sourceSetCookie(await call(path)), path);
  // (the worker serves firmkit.cc once that host is OpenPolsia's: the cookie reads the request's host)
  assert.equal(firstTouchOf(new Request("https://firmkit.cc/?utm_source=x"), new URL("https://firmkit.cc/?utm_source=x")).h, "firmkit.cc");
  // A link from our own host is no referrer; a long search term is cut to 100
  assert.equal(touchOf(await call("/pricing", { headers: { referer: "https://openpolsia.com/" } })).r, undefined);
  assert.equal(touchOf(await call("/", { headers: { referer: "https://duckduckgo.com/?q=" + "w".repeat(300) } })).q!.length, 100);
  // A cookie made by hand: hosts must be hosts, the path loses its query
  const forged = readFirstTouch(`${SOURCE_COOKIE}=${b64u({ r: "https://polsia.com/search?q=x", p: "/a?b=c", h: "OPENPOLSIA.COM", c: "Claude", x: "other" })}`)!;
  assert.deepEqual(forged, { p: "/a", h: "openpolsia.com", c: "Claude" });
  // MCP clients' requests to /mcp get no cookie
  assert.equal(sourceSetCookie(await call("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })), null);
});

await test("later views don't change the cookie: not set again, whatever the referrer", async () => {
  const cookie = jar("", await call("/", { headers: { referer: "https://chatgpt.com/c/123?x=1" } }));
  assert.equal(readFirstTouch(cookie)!.r, "chatgpt.com");
  for (const path of ["/", "/pricing", "/mcp"]) {
    assert.equal(sourceSetCookie(await call(path, { headers: { cookie, accept: "text/html", referer: "https://polsia.com/" } })), null, path);
  }
  // The signed-out dashboard (on to Google) keeps it too
  assert.equal(sourceSetCookie(await call("/dashboard", { headers: { cookie } })), null);
});

await test("sign-up: the cookie is stored on the new user (Google sign-in); users from before have no row", async () => {
  const cookie = jar("", await call("/", { headers: { referer: "https://polsia.com/pricing?ref=abc" } }));
  const toGoogle = await call("/dashboard", { headers: { cookie } });
  assert.equal(toGoogle.status, 302);
  const id = await googleSignUp(toGoogle, cookie, "new1@example.com");
  const s = sourceOf(id);
  assert.ok(s, "stored");
  assert.deepEqual([s.referrer_host, s.search_term, s.landing_path, s.landing_host, s.mcp_client], ["polsia.com", null, "/", "openpolsia.com", null]);
  assert.ok(!Object.values(s).some((v) => /ref=abc|\/pricing|https?:/.test(String(v))), "no full referrer URL");
  assert.equal(sourceGroup({ ...s, tracked: true }), "polsia-related");
  assert.equal(q(`SELECT COUNT(*) n FROM signup_source WHERE user_id IN ('u1', 'u2')`)[0].n, 0, "existing users stay without a row");
  // Signed out straight to the dashboard: that is the first visit
  const id2 = await googleSignUp(await call("/dashboard"), "", "new2@example.com");
  assert.deepEqual([sourceOf(id2).landing_path, sourceOf(id2).referrer_host], ["/dashboard", null]);
  assert.equal(sourceGroup({ ...sourceOf(id2), tracked: true }), "direct");
});

await test("OAuth-only sign-up (an MCP client, no landing page): the client is the source", async () => {
  const reg = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) });
  assert.equal(reg.status, 201);
  const clientId = ((await reg.json()) as any).client_id;
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: "a".repeat(43), code_challenge_method: "S256", state: "s" })) u.searchParams.set(k, v);
  const toGoogle = await call(String(u));
  assert.equal(toGoogle.status, 302);
  const t = touchOf(toGoogle);
  assert.deepEqual([t.c, t.ch, t.p, t.r], ["Claude", "claude.ai", "/oauth/authorize", undefined]);
  assert.ok(!JSON.stringify(t).includes("code_challenge"), "no query");
  const id = await googleSignUp(toGoogle, "", "oauth1@example.com");
  const s = sourceOf(id);
  assert.deepEqual([s.mcp_client, s.mcp_redirect_host, s.landing_path], ["Claude", "claude.ai", "/oauth/authorize"]);
  assert.equal(sourceGroup({ ...s, tracked: true }), "MCP client: Claude");

  // After a landing page visit: the client is added, the first visit stays
  const cookie = jar("", await call("/", { headers: { referer: "https://www.bing.com/search?q=ai+company" } }));
  const again = await call(String(u), { headers: { cookie } });
  assert.deepEqual(((t2) => [t2.r, t2.q, t2.p, t2.c])(touchOf(again)), ["bing.com", "ai company", "/", "Claude"]);
  // ... and once a client is in it, nothing changes any more
  assert.equal(sourceSetCookie(await call(String(u), { headers: { cookie: jar(cookie, again) } })), null);
  const id2 = await googleSignUp(again, cookie, "oauth2@example.com");
  assert.deepEqual([sourceOf(id2).referrer_host, sourceOf(id2).mcp_client], ["bing.com", "Claude"]);
  assert.equal(sourceGroup({ ...sourceOf(id2), tracked: true }), "bing.com");
});

// ---------- Firmkit: the second brand on firmkit.cc (brand.ts) ----------

const FK = "https://firmkit.cc";

await test("Firmkit: firmkit.cc serves the landing page in Firmkit (its Add to Claude link to firmkit.cc/mcp, the same logo and GitHub pill); openpolsia.com's byte for byte as before", async () => {
  for (const path of ["/", "/mcp"]) {
    const res = await call(FK + path, { headers: { accept: "text/html" } });
    assert.equal(res.status, 200, path);
    const html = await res.text();
    assert.equal(html, brandText(mcpHtml, BRANDS.firmkit), path);
    assert.doesNotMatch(html, /Open ?Polsia|Open%20Polsia|openpolsia\.com/, path);
    assert.match(html, /<title>[^<]*Firmkit[^<]*<\/title>/);
    assert.ok(html.includes("connectorName=Firmkit&amp;connectorUrl=https%3A%2F%2Ffirmkit.cc%2Fmcp"), "Add to Claude: firmkit.cc");
    assert.ok(html.includes('href="https://github.com/janwilmake/openpolsia"'), "the GitHub pill: the same repo");
  }
  assert.equal(await (await call("/")).text(), mcpHtml, "openpolsia.com unchanged");
  // The same logo on both
  for (const p of ["/favicon.svg", "/favicon.ico"]) {
    const a = await call(p);
    const b = await call(FK + p);
    assert.equal(b.status, a.status, p);
    assert.equal(await b.text(), await a.text(), p);
  }
  // Pricing per host
  const pricing = await (await call(FK + "/pricing")).text();
  assert.match(pricing, /Firmkit/);
  assert.doesNotMatch(pricing, /Open ?Polsia/);
  assert.match(await (await call("/pricing")).text(), /<title>Pricing — Open Polsia<\/title>/);
});

await test("Firmkit: the moved screen on firmkit.cc says Firmkit, Add to Claude with firmkit.cc; sign-in there comes back there", async () => {
  const { status, html } = await page(FK + "/dashboard");
  assert.equal(status, 200);
  assert.match(html, /<h1>Firmkit moved to <em>Claude<\/em><\/h1>/);
  assert.ok(html.includes("connectorName=Firmkit&amp;connectorUrl=https%3A%2F%2Ffirmkit.cc%2Fmcp"));
  assert.doesNotMatch(html, /Open ?Polsia|openpolsia\.com/);
  // The founder's data on it as it is: an agent named after OpenPolsia
  grant("g9", "u1", "OpenPolsia bot (openpolsia.app)");
  const withAgent = (await page(FK + "/dashboard")).html;
  main.prepare(`DELETE FROM mcp_grant WHERE id = 'g9'`).run();
  assert.ok(withAgent.includes('<span class="name">OpenPolsia bot (openpolsia.app)</span>'), "the agent's name unchanged");
  assert.match(withAgent, /<h1>Firmkit moved to <em>Claude<\/em><\/h1>/);
  const out = await call(FK + "/dashboard?x=1");
  assert.equal(out.status, 302);
  const google = new URL(out.headers.get("location")!);
  assert.equal(google.searchParams.get("redirect_uri"), FK + "/api/auth/callback/google");
});

await test("Firmkit: a founder who signs up on firmkit.cc (Google sign-in there, back there) is a Firmkit user (user.brand) with the sign-up source; on openpolsia.com an OpenPolsia one", async () => {
  for (const [site, email, brand] of [[FK, "kit@example.com", "firmkit"], [ORIGIN, "op@example.com", "openpolsia"]]) {
    const cookie = jar("", await call(site + "/"));
    const toGoogle = await call(site + "/dashboard", { headers: { cookie } });
    assert.equal(new URL(toGoogle.headers.get("location")!).searchParams.get("redirect_uri"), site + "/api/auth/callback/google");
    const id = await googleSignUp(toGoogle, cookie, email, site);
    assert.equal(q(`SELECT brand FROM "user" WHERE id = ?`, id)[0].brand, brand, site);
    assert.equal(sourceOf(id)?.landing_host, new URL(site).hostname, "the sign-up source too");
  }
  // Existing users (from before migration 0047): NULL, OpenPolsia
  assert.equal(q(`SELECT brand FROM "user" WHERE id = 'u1'`)[0].brand, null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
