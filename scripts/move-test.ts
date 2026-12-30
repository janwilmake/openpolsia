// Checks for the move to Claude (research/mcp-only.md, step 8):
// node scripts/check.mjs move. The real worker (src/worker.ts) with D1 on
// Node's SQLite and a fake company DO, and the real CompanyDO on Node's
// SQLite with an in-memory storage.
// - The signed-in pages (pages/account-pages.ts) and their menu
//   (account-nav.ts, the brand to /) on each, the billing and domain pages
//   too: /dashboard lists the founder's companies A to Z, each with one
//   list A to Z: its apps (by their own domain, or name), a repo of an app
//   as an icon after it, repos without an app, the domains they hold
//   without an app (parked) (two D1 reads with 30 companies, 100 domains,
//   parked domains and repos, no company DO call); an app with only a
//   preview through /dashboard/app/<company>/<app>/preview (members only),
//   /dashboard/<company> its addresses and repos, /mcp in a browser 301 to /account#agents: the connected agents
//   with Revoke and Revoke all (names escaped; another user's grant can't be revoked) and /start's three
//   AIs, while MCP clients get /mcp as before, /account
//   Export and Delete (the emailed-link POSTs only), Log out a same-origin
//   POST. The company DO writes its repo names to D1 when they change.
//   Signed out: to Google, and back to the same address after.
// - Every return address into /dashboard lands somewhere that works:
//   Stripe Checkout and the billing portal (/dashboard?billing=...),
//   Stripe's onboarding return and refresh (/api/company/:id/stripe/onboard
//   -> /dashboard/:slug?payments=...), Connect with Cloudflare's expired
//   state (/dashboard?domain_cf=expired); one line each, from a fixed list
//   (nothing from the URL shown). /dashboard/:slug/domain stays the domain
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
// - Firmkit (brand.ts): firmkit.ai serves the same pages in Firmkit (the
//   landing page, pricing, the signed-in pages; the same logo), sign-in there
//   comes back there, and a founder who signs up there is a Firmkit user.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { recordSent } from "../src/capabilities/email/mail-record";
import { CompanyDO } from "../src/platform/company-do";
import { ADD_TO_CLAUDE_URL, accountPageHTML, dashboardHTML, movedNotice } from "../src/platform/pages/account-pages";
import { domainSalesPageHTML } from "../src/capabilities/domains/pages/domain-sales-page";
import { billingMessageHTML } from "../src/capabilities/payments/pages/billing";
import { accountNav } from "../src/platform/pages/account-nav";
import { brandOfHost } from "../src/platform/brand";
import { handleInboundMail, type InboundMail } from "../src/capabilities/email/inbound-mail";
import { firstTouchOf, readFirstTouch, sourceGroup, SOURCE_COOKIE } from "../src/platform/signup-source";
import { createCard } from "../src/platform/cards";
import { BRANDS, brandText } from "../src/platform/brand";
import { alsoWorksIn, landingHTML } from "../src/platform/pages/landing";
import { withMicrosoft } from "../src/platform/pages/sign-in-choices";
import { GUIDE_PAGES } from "../src/platform/pages/guides";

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
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT, fee_bps INTEGER);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, task_credits INTEGER DEFAULT 50, tasks_used INTEGER DEFAULT 0, subscription_status TEXT DEFAULT 'none',
    stripe_customer_id TEXT, stripe_subscription_id TEXT, subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT, created_at TEXT, deleted_at TEXT);
`);
for (const m of [
  "0008_usage_metrics", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0041_mcp_secret_link", "0042_mcp_sessions", "0022_files", "0027_stripe_connect",
  "0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0146_app_user_domains", "0026_mail_domain", "0064_mail_domains", "0044_routine_triggers", "0046_signup_source", "0047_brand", "0051_onboarding", "0065_domain_sales", "0093_domain_import", "0096_company_repo", "0106_company_app", "0107_dashboard_links", "0110_domain_hostnames", "0112_company_traffic", "0113_mcp_call_company", "0120_file_total", "0150_company_documents", "0072_members", "0073_client_name", "0115_stripe_owner_account", "0213_stripe_shared_moved", "0070_company_identity", "0068_user_country"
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
const notAlone = new Set<string>();
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    // An app's preview address (CompanyDO.appPreviewUrl): c1's draft only
    // (Get paid: only its owner ever in it, unless a test says otherwise)
    onlyItsOwner: async () => !notAlone.has(id),
    appPreviewUrl: async (name: string) => (doFetches.push([id, "appPreviewUrl:" + name]), id === "c1" && name === "draft" ? "https://draft--preview-tok123--acme.openpolsia.app" : null),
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
async function call(path: string, init: RequestInit & { cf?: { country?: string } } = {}): Promise<Response> {
  const req = new Request(path.startsWith("http") ? path : ORIGIN + path, { redirect: "manual", ...init });
  // Cloudflare's country of the visit (request.cf: founder-country.ts)
  if (init.cf) Object.defineProperty(req, "cf", { value: init.cf });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.1");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
/** A signed-out page's redirect: to the sign-in page (sign-in.ts) with
 *  where to come back; its Google button then: Google's redirect */
async function viaGoogle(res: Response, cookie?: string): Promise<Response> {
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get("location")!);
  assert.equal(to.pathname, "/sign-in", "to the sign-in page");
  return call(to.origin + "/sign-in", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}) },
    body: "via=google&next=" + encodeURIComponent(to.searchParams.get("next") || "")
  });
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
const mcpHtml = withMicrosoft(landingHTML(readFileSync(join(ROOT, "public/mcp.html"), "utf8")), false);
// firmkit.ai's: the same and one line in the footer, who runs it (landing.ts runBy)
const firmkitHtml = withMicrosoft(landingHTML(readFileSync(join(ROOT, "public/mcp.html"), "utf8"), undefined, undefined, BRANDS.firmkit), false);
assert.equal(firmkitHtml.replace(/\n    <p class="sf-by"[^\n]*<\/p>/, ""), mcpHtml);
/** A page without its addresses for search engines, which name openpolsia.com
 *  on every host (site-seo.ts SEO_HOME): the canonical and hreflang links,
 *  og:url, JSON-LD urls. Any other mention of OpenPolsia is left in. */
const withoutSeoTags = (html: string) =>
  html.replace(/<link rel="canonical" href="https:\/\/openpolsia\.com[^"]*" \/>|<link rel="alternate" hreflang="[^"]+" href="https:\/\/openpolsia\.com[^"]*" \/>|<meta property="og:url" content="https:\/\/openpolsia\.com[^"]*" \/>|"(?:url|@id|item|mainEntityOfPage)":"https:\/\/openpolsia\.com[^"]*"/g, "");

// ---------- The signed-in pages: the menu, /dashboard, a company, /mcp, /account ----------

// Own domains: c1's website live (www.acme.test), a pending one for its
// shop app, a live preview address; another founder's c2 one live
const dom = (host: string, company: string, app: string | null, env: string, live: boolean) =>
  main
    .prepare(`INSERT INTO custom_domain (hostname, company_id, token, app_name, env, status, ssl_status, created_at) VALUES (?, ?, 't', ?, ?, ?, ?, ?)`)
    .run(host, company, app, env, live ? "active" : "pending", live ? "active" : "pending_validation", now);
dom("www.acme.test", "c1", null, "production", true);
dom("shop.acme.test", "c1", "shop", "production", false);
dom("crm.acme.test", "c1", "crm", "production", true);
// The website's bare domain, sent on to www (domain-setup.ts)
main.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, status, ssl_status, created_at, updated_at) VALUES ('acme.test', 'www.acme.test', 'c1', 'active', 'active', ?, ?)`).run(now, now);
dom("preview.acme.test", "c1", null, "preview", true);
dom("www.other.test", "c2", null, "production", true);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, brand) VALUES ('c3', 'u1', 'Beta <i>Co</i>', 'beta', 'describe', ?, 'firmkit')`).run(now);
// Repos (the names the company DO writes to D1 with the app whose folder
// each mirrors: repo-index.ts): c1 the website's and the crm app's, one
// without an app; c2 one
const repo = (company: string, name: string, app: string | null = null) => main.prepare(`INSERT INTO company_repo (company_id, name, app) VALUES (?, ?, ?)`).run(company, name, app);
repo("c1", "site", "site");
repo("c1", "crm-code", "crm");
repo("c1", "booking");
repo("c2", "secret-repo");
// Apps (the names the company DO writes to D1: repo-index.ts): c1's
// pipeline (no own domain), shop (its own domain still pending), crm (one
// live own domain) and draft (only a preview); c2 one. (One own domain
// per app and environment in D1: several per app only on the page checks,
// check-dashboard.mjs)
const liveApp = (company: string, name: string, live = true) => main.prepare(`INSERT INTO company_app (company_id, name, live) VALUES (?, ?, ?)`).run(company, name, live ? 1 : 0);
liveApp("c1", "pipeline");
liveApp("c1", "shop");
liveApp("c1", "crm");
liveApp("c1", "draft", false);
liveApp("c2", "secret-app");
// Registered domains (domain-sales.ts): c1 holds acme.test (its www is on the
// website: not parked), old-acme.test (no app: parked, auto-renew on),
// star.test (a "*" on it: not parked) and a sandbox one; c2 one parked
const reg = (domain: string, company: string, o: { sandbox?: number; state?: string; autoRenew?: number } = {}) =>
  main
    .prepare(
      `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, expires_at, auto_renew, created_at, updated_at)
       VALUES (?, ?, ?, 'u1', 1, ?, ?, 1000, 1000, 1100, '{}', ?, '2027-03-01T00:00:00.000Z', ?, ?, ?)`
    )
    .run("dr_" + domain, domain, company, o.state || "registered", o.sandbox || 0, now, o.autoRenew ?? 1, now, now);
reg("acme.test", "c1");
reg("old-acme.test", "c1");
reg("star.test", "c1");
reg("sandbox-acme.test", "c1", { sandbox: 1 });
reg("lapsed-acme.test", "c1", { state: "lapsed" });
reg("other-parked.test", "c2");
main.prepare(`INSERT INTO domain_wildcard (zone, company_id, token, created_at, updated_at) VALUES ('star.test', 'c1', 't', ?, ?)`).run(now, now);
// Members (members.ts): the companies one is a member of are listed too
main.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));

const menuOf = (html: string) => html.slice(html.indexOf('<header class="opn">'), html.indexOf("</header>") + 9);

await test("the menu on every signed-in page: the brand to /dashboard, Companies, Billing; the bell to Approvals; the name opening the email, Account and Log out (a POST); the page marked", async () => {
  for (const [path, current] of [["/dashboard", "/dashboard"], ["/dashboard/acme", "/dashboard"], ["/dashboard/acme/domain?app=site", "/dashboard"], ["/account", "/account"]] as const) {
    const p = await page(path);
    assert.equal(p.status, 200, path);
    const menu = menuOf(p.html);
    assert.ok(menu.includes('<a class="opn-brand" href="/">'), `${path}: the brand to the landing page`);
    for (const [href, label] of [["/dashboard", "Companies"], ["/billing", "Billing"], ["/account", "Account"]]) assert.ok(menu.includes(`href="${href}"`) && menu.includes(`>${label}</a>`), `${path}: ${label}`);
    assert.ok(!menu.includes('href="/mcp"') && !menu.includes(">Agents</a>"), `${path}: no Agents item`);
    assert.match(menu, /<a class="opn-bell" href="\/approvals" aria-label="Approvals, 0 waiting" title="Approvals"><svg[^>]*>[\s\S]*?<\/svg><\/a>/, `${path}: the bell, no number at 0`);
    assert.equal((menu.match(/aria-current="page"/g) || []).length, 1, path);
    assert.ok(menu.includes(`<a class="opn-l" href="${current}" aria-current="page">`), `${path}: ${current} marked`);
    assert.ok(menu.includes("<span>Ada &lt;b&gt;Founder&lt;/b&gt;</span></summary>"), `${path}: the name opens it`);
    assert.ok(menu.includes('<span class="opn-em" title="founder@example.com">founder@example.com</span>'), path);
    assert.ok(/<div class="opn-dd">[\s\S]*>Account<\/a><form method="post" action="\/sign-out"><button type="submit">Log out<\/button><\/form><\/div><\/details>/.test(menu), path);
    assert.ok(!menu.includes("<script") && !menu.includes("onclick"), `${path}: no script in the menu`);
  }
});

await test("the same menu on /dashboard, a company's page and /account: picture, name, email, items and bell, as accountNav makes it for the signed-in founder (only the page marked differs; /billing's: finances-test.ts)", async () => {
  const before = main.prepare(`SELECT image FROM "user" WHERE id = 'u1'`).get() as { image: string | null };
  main.prepare(`UPDATE "user" SET image = 'https://lh3.googleusercontent.com/a/fake-menu=s96-c' WHERE id = 'u1'`).run();
  try {
    const pic = "https://lh3.googleusercontent.com/a/fake-menu=s96-c";
    const want = accountNav({ email: "founder@example.com", me: { name: "Ada <b>Founder</b>", image: pic }, brand: brandOfHost(new URL(ORIGIN).hostname), approvals: 0 });
    assert.ok(want.includes(`<img class="av" src="${pic}"`), want);
    for (const path of ["/dashboard", "/dashboard/acme", "/account"]) {
      const p = await page(path);
      assert.equal(p.status, 200, path);
      assert.equal(menuOf(p.html).replace(/ aria-current="page"/g, ""), want, path);
    }
  } finally {
    main.prepare(`UPDATE "user" SET image = ? WHERE id = 'u1'`).run(before?.image ?? null);
  }
});

await test("/dashboard: every company of the founder's, A to Z, each with one list A to Z: its apps (by domain or name), repos without an app, parked domains; no company DO call", async () => {
  const before = doFetches.length;
  const { status, html } = await page("/dashboard");
  assert.equal(status, 200);
  assert.equal(doFetches.length, before, "no company DO call");
  assert.match(html, /<h1>Companies<small>2<\/small><\/h1>/);
  assert.ok(html.indexOf("Acme") < html.indexOf("Beta &lt;i&gt;Co&lt;/i&gt;"), "A to Z, names escaped");
  assert.ok(!html.includes("<i>Co</i>"));
  assert.ok(html.includes('<a class="name" href="/dashboard/acme">Acme</a>'));
  const row = html.slice(html.indexOf('<span class="doms">'), html.indexOf("</li>", html.indexOf('<span class="doms">')));
  const T = ' target="_blank" rel="noopener"';
  // The website on www.acme.test and acme.test (its alias): one entry, the bare domain, to the live address; its repo as an icon
  assert.ok(row.includes(`<span><a href="https://www.acme.test"${T}>acme.test</a><a class="ri" href="https://openpolsia.com/repo/acme/site"${T} title="site" aria-label="Repo site"><svg`), row);
  assert.ok(!row.includes(">www.acme.test<") && !row.includes(">site</a>"), "no second entry for www, the website's name or its repo");
  assert.ok(!row.includes(">preview.acme.test<"), "preview addresses: not in the list");
  // One own domain: the domain, not the name; its repo as an icon
  assert.ok(row.includes(`<span><a href="https://crm.acme.test"${T}>crm.acme.test</a><a class="ri" href="https://openpolsia.com/repo/acme/crm-code"`) && !row.includes(">crm</a>") && !row.includes(">crm-code</a>"));
  // No own domain: the name, to its apps-domain address
  assert.ok(row.includes(`<span><a href="https://pipeline--acme.openpolsia.app"${T}>pipeline</a></span>`));
  // Its only domain pending: the domain, dim, to where the app runs meanwhile
  assert.ok(row.includes(`<span><a class="dim" title="Pending" href="https://shop--acme.openpolsia.app"${T}>shop.acme.test</a></span>`) && !row.includes(">shop</a>"));
  // Only a preview: dim, to our preview link (the token stays in the DO)
  assert.ok(row.includes('<span><a class="dim" title="Preview" href="/dashboard/app/c1/draft/preview">draft</a></span>'));
  // A repo without an app: its own entry with the icon
  assert.ok(row.includes(`<span class="rp"><svg`) && row.includes(`</svg><a href="https://openpolsia.com/repo/acme/booking"${T}>booking</a></span>`));
  assert.ok(!html.includes("secret-repo") && !html.includes("secret-app"), "another founder's repos and apps aren't listed");
  // Held domains without an app: parked, dim, with their renewal date
  assert.ok(row.includes('<span><a class="dim" href="/dashboard/acme/domains" title="Parked">old-acme.test</a> <span class="to">renews 2027-03-01</span></span>'));
  assert.equal((html.match(/title="Parked"/g) || []).length, 1, "on an app, under a \"*\", the sandbox's, a lapsed one and another founder's: not parked");
  // A to Z by what is shown
  const order = [">acme.test<", ">booking<", ">crm.acme.test<", ">draft<", ">old-acme.test<", ">pipeline<", ">shop.acme.test<"].map((s) => row.indexOf(s));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || order[i - 1] < n)), row);
  assert.ok(!html.includes(">acme.openpolsia.app<"), "a website on its own domain: not its apps-domain address");
  assert.ok(html.includes('<a href="https://beta.firmkit.cloud" target="_blank" rel="noopener">site</a>'), "no own domain: the website by name, to the address on its brand's apps domain");
  assert.ok(!html.includes("Other Co") && !html.includes("www.other.test"), "another founder's company isn't listed");
  assert.ok(html.includes(`href="${ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")}" target="_blank" rel="noopener">`), "Add to Claude, the landing page's link");
  // (the site's footer, site-chrome.ts, has its own line under the brand)
  assert.equal((html.slice(0, html.indexOf('<footer class="sf">')).match(/<p[ >]/g) || []).length, 0, "no paragraphs without a notice");
  for (const l of ["/pricing", "/docs", "/security", "/status", "/privacy", "/terms"]) assert.ok(html.includes(`<a href="${l}">`), l);
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(js);
});

await test("/dashboard: each company's files (documents and stored files, counts kept in D1) as an icon to /repo/<slug>/files; none: nothing; no company DO call", async () => {
  main.prepare(`INSERT INTO company_documents (company_id, n) VALUES ('c1', 40), ('c2', 7)`).run();
  main.prepare(`INSERT INTO file_total (company_id, files, bytes, counted_at) VALUES ('c1', 2, 10, ?)`).run(now);
  try {
    const before = doFetches.length;
    const { html } = await page("/dashboard");
    assert.equal(doFetches.length, before, "no company DO call");
    assert.ok(html.includes(`<a href="https://openpolsia.com/repo/acme/files" target="_blank" rel="noopener" title="42 files"><svg`) && html.includes("</svg>42</a>"), "documents and stored files");
    assert.equal((html.match(/\/files" target/g) || []).length, 1, "a company without files: no icon; another founder's: not listed");
  } finally {
    main.prepare(`DELETE FROM company_documents`).run();
    main.prepare(`DELETE FROM file_total`).run();
  }
});

await test("/dashboard: two sites on x and www.x of one app each, a redirect app (company_app.live 2) on www.y, repos named after an app and the company: three entries, the redirect app's too", async () => {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u5', 'Two', 'two@example.com', 1, ?, ?)`).run(now, now);
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('t2', 'u5', 'Co Two', 'cotwo', 'describe', ?)`).run(now);
  for (const [host, app] of [["shopper.test", "shopper"], ["www.shopper.test", "shopper"], ["cotwo.test", "site"], ["www.cotwo.test", "site"], ["www.yonder.test", "www-yonder"]]) dom(host, "t2", app, "production", true);
  liveApp("t2", "shopper");
  main.prepare(`INSERT INTO company_app (company_id, name, live) VALUES ('t2', 'www-yonder', 2)`).run();
  repo("t2", "shopper");
  repo("t2", "cotwo");
  const { html } = await page("/dashboard", await sessionCookie("u5"));
  const row = html.slice(html.indexOf('<span class="doms">'), html.indexOf("</li>", html.indexOf('<span class="doms">')));
  const T = ' target="_blank" rel="noopener"';
  const icon = (name: string) => `<a class="ri" href="https://openpolsia.com/repo/cotwo/${name}"${T} title="${name}" aria-label="Repo ${name}"><svg`;
  assert.ok(row.startsWith(`<span class="doms"><span><a href="https://cotwo.test"${T}>cotwo.test</a>${icon("cotwo")}`), row);
  assert.ok(row.includes(`</svg></a></span><span><a href="https://shopper.test"${T}>shopper.test</a>${icon("shopper")}`), row);
  assert.ok(row.includes(`<span><a href="https://www.yonder.test"${T}>www.yonder.test</a></span>`), row);
  assert.equal((row.match(/<span>/g) || []).length, 3, row);
  assert.ok(!/>www\.(shopper|cotwo)|>shopper<|>cotwo</.test(row), row);
});

await test("/dashboard: the website only once deployed (its company_app row, repo-index.ts): none deployed, no entry; only a preview, dim to it; live (a static site on its own domain), as before; not indexed yet, shown", async () => {
  const T = ' target="_blank" rel="noopener"';
  const siteRow = (company: string, live: number | null) => {
    main.prepare(`DELETE FROM company_app WHERE company_id = ? AND name = 'site'`).run(company);
    if (live !== null) main.prepare(`INSERT INTO company_app (company_id, name, live) VALUES (?, 'site', ?)`).run(company, live);
  };
  const betaRow = (html: string) => html.slice(html.indexOf('<a class="name" href="/dashboard/beta">'), html.indexOf("</li>", html.indexOf('<a class="name" href="/dashboard/beta">')));
  const acmeRow = (html: string) => html.slice(html.indexOf('<a class="name" href="/dashboard/acme">'), html.indexOf("</li>", html.indexOf('<a class="name" href="/dashboard/acme">')));
  try {
    // Not indexed yet (no row): shown, live
    let html = (await page("/dashboard")).html;
    assert.ok(betaRow(html).includes(`<a href="https://beta.firmkit.cloud"${T}>site</a>`), betaRow(html));
    assert.ok((await page("/dashboard/beta")).html.includes(">website<"));
    // None deployed (its address says "Not live yet"): no entry, no website address
    siteRow("c3", -1);
    html = (await page("/dashboard")).html;
    assert.ok(!betaRow(html).includes("beta.firmkit.cloud") && !betaRow(html).includes(">site</a>"), betaRow(html));
    const pageC3 = (await page("/dashboard/beta")).html;
    assert.ok(!pageC3.includes(">website<") && !pageC3.includes("beta.firmkit.cloud</a>"), "no website address on its page");
    assert.ok(!pageC3.includes("<h2>Apps</h2>"), "the website's row isn't an app");
    // Only a preview: dim, to its preview
    siteRow("c3", 0);
    html = (await page("/dashboard")).html;
    assert.ok(betaRow(html).includes('<a class="dim" title="Preview" href="/dashboard/app/c3/site/preview">site</a>'), betaRow(html));
    assert.ok(!(await page("/dashboard/beta")).html.includes(">website<"));
    // Live (a static website on its own domain): the domain links to it as before, not "No live app"
    siteRow("c1", 1);
    html = (await page("/dashboard")).html;
    assert.ok(acmeRow(html).includes(`<span><a href="https://www.acme.test"${T}>acme.test</a><a class="ri" href="https://openpolsia.com/repo/acme/site"`), acmeRow(html));
    assert.ok(!acmeRow(html).includes("No live app"), acmeRow(html));
    assert.ok(!acmeRow(html).includes(">site</a>"), "the website's row isn't an app of its own");
    assert.ok((await page("/dashboard/acme")).html.includes(">website<"));
    // None deployed but an own domain on it: that domain dim (No live app)
    siteRow("c1", -1);
    html = (await page("/dashboard")).html;
    assert.ok(acmeRow(html).includes('<a class="dim" href="/dashboard/acme" title="No live app">acme.test</a>'), acmeRow(html));
  } finally {
    siteRow("c1", null);
    siteRow("c3", null);
  }
});

await test("/dashboard with no companies: the signed-in address, Get started, and Use another account (the same words for everyone)", () => {
  const html = dashboardHTML({ email: "x<b>@example.com", companies: [] });
  assert.match(html, /No companies for <strong>x&lt;b&gt;@example\.com<\/strong>\.<\/span><a class="cta big" href="\/start">Get started<\/a>/);
  assert.ok(!html.includes("x<b>"), "escaped");
  assert.ok(
    html.includes('<form class="other" method="post" action="/sign-out"><input type="hidden" name="then" value="sign-in"><span class="muted">Signed up with another email?</span><button type="submit">Use another account</button></form>')
  );
  // Nothing about other accounts beyond that line: the same words for anyone
  const empty = (h: string, email: string) => h.match(/<div class="empty">[^]*?<\/div>/)![0].replaceAll(email, "E");
  assert.equal(empty(html, "x&lt;b&gt;@example.com"), empty(dashboardHTML({ email: "y@example.com", companies: [] }), "y@example.com"));
  // With companies: no such line
  assert.ok(!dashboardHTML({ email: "x@example.com", companies: [{ id: "c1", name: "Acme", role: "owner", domains: [], parked: [], apps: [], repos: [], people: [] } as any] }).includes("Use another account"));
});

await test("/dashboard with 30 companies, 100 domains, 30 parked domains and 60 repos: two D1 reads, every company listed", async () => {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u30', 'Many', 'many@example.com', 1, ?, ?)`).run(now, now);
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u30', 'member', ?)`).run(now);
  main.prepare(`UPDATE "user" SET image = 'https://lh3.googleusercontent.com/a/fake-ada=s96-c' WHERE id = 'u1'`).run();
  for (let i = 0; i < 30; i++) {
    main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, 'u30', ?, ?, 'describe', ?)`).run(`m${i}`, `Co ${String(i).padStart(2, "0")}`, `co${i}`, now);
    for (let j = 0; j < (i < 10 ? 4 : 3); j++) dom(`d${j}.co${i}.test`, `m${i}`, j ? `app${j}` : null, "production", j < 2);
    repo(`m${i}`, "site", "site");
    repo(`m${i}`, `app-${i}`);
    liveApp(`m${i}`, "app1");
    liveApp(`m${i}`, "app2");
    reg(`parked-co${i}.test`, `m${i}`);
  }
  const reads: string[] = [];
  const prepare = DB.prepare;
  (DB as any).prepare = (sql: string) => (reads.push(sql), prepare(sql));
  try {
    const many = await sessionCookie("u30");
    const before = doFetches.length;
    const { html } = await page("/dashboard", many);
    // (the MCP calls' read, overview-numbers.ts, and looseDomains name the companies too: not these)
    const overview = reads.filter((s) => /custom_domain|company_repo|FROM "company" c WHERE/.test(s) && !/FROM mcp_call|FROM domain_registration r\s+WHERE r\.user_id/.test(s));
    assert.equal(overview.length, 2, overview.join("\n"));
    assert.equal(doFetches.length, before, "no company DO call");
    assert.match(html, /<h1>Companies<small>31<\/small><\/h1>/);
    assert.equal((html.match(/<li><span class="co">/g) || []).length, 31);
    // A member's company: listed with the role; its page without settings
    assert.ok(html.includes('<a class="name" href="/dashboard/acme">Acme</a><span class="pill off">member</span>'));
    const member = await page("/dashboard/acme", many);
    assert.equal(member.status, 200);
    assert.ok(member.html.includes(">www.acme.test</a>") && !member.html.includes("Settings</a>") && !member.html.slice(0, member.html.indexOf('<footer class="sf">')).includes("Own domain") && !member.html.includes("Domains bought here") && !member.html.includes("/billing?company="));
    // Apps in the same read: one on a live own domain (shown as it), one whose own is still pending (dim, to its apps-domain address)
    assert.ok(html.includes('<span><a href="https://d1.co29.test" target="_blank" rel="noopener">d1.co29.test</a></span>'));
    assert.ok(html.includes('<span><a class="dim" title="Pending" href="https://app2--co0.openpolsia.app" target="_blank" rel="noopener">d2.co0.test</a></span>'));
    // A domain of an app not listed (app3): its own entry, dim
    assert.ok(html.includes('<span><a class="dim" href="/dashboard/co0" title="No live app">d3.co0.test</a></span>'));
    // Repos in the same read: the website's as an icon, the others their own entry
    assert.ok(html.includes('<a href="https://openpolsia.com/repo/co29/app-29" target="_blank" rel="noopener">app-29</a>'));
    assert.ok(html.includes('<a class="ri" href="https://openpolsia.com/repo/co29/site"'));
    assert.equal((html.match(/class="rp"/g) || []).length, 31);
    // A member sees the company's apps, on the dashboard and its page
    assert.ok(html.includes('rel="noopener">pipeline</a>'));
    assert.ok(member.html.includes('<h2>Apps</h2>') && member.html.includes('<a class="name" href="https://pipeline--acme.openpolsia.app" target="_blank" rel="noopener">pipeline</a>'));
    // People: c1 (its owner and u30) as a stack, each with name and email;
    // u30's own companies (only them) without one; nobody from other companies
    const stack = html.slice(html.indexOf('<span class="ppl">'), html.indexOf('<span class="doms">', html.indexOf('<span class="ppl">')));
    assert.equal((html.match(/<span class="ppl">/g) || []).length, 1, "only the company with more than one person");
    assert.ok(stack.indexOf("Ada &lt;b&gt;Founder&lt;/b&gt; &lt;founder@example.com&gt;") < stack.indexOf("Many &lt;many@example.com&gt;") && stack.includes(">M</span>"), stack);
    assert.ok(stack.includes('<img class="av" src="https://lh3.googleusercontent.com/a/fake-ada=s96-c"') && stack.includes('referrerpolicy="no-referrer" loading="lazy"'));
    assert.ok(!html.includes("other@example.com") && !html.includes("<b>Founder"), "nobody outside the companies they share; names escaped");
    // A parked domain each, in the same read (and c1's for its member, linked to its page)
    assert.equal((html.match(/title="Parked"/g) || []).length, 31);
    assert.ok(html.includes('<a class="dim" href="/dashboard/co29/domains" title="Parked">parked-co29.test</a>') && html.includes('<a class="dim" href="/dashboard/acme" title="Parked">old-acme.test</a>'));
  } finally {
    (DB as any).prepare = prepare;
  }
});

await test("/dashboard/<company>: its addresses (live or pending with where the app runs, Settings per app), its apps-domain and email address, its repos, the domain pages; another founder's goes to /dashboard", async () => {
  for (const path of ["/dashboard/acme", "/dashboard/acme/tasks", "/dashboard/acme/documents", "/dashboard/acme/emails"]) {
    const { status, html } = await page(path);
    assert.equal(status, 200, path);
    assert.match(html, /<h1>Acme<\/h1>/, path);
  }
  const { html } = await page("/dashboard/acme");
  assert.ok(html.includes('<a href="https://www.acme.test" target="_blank" rel="noopener">www.acme.test</a></span><span class="end">website <span class="pill">Live</span><a href="/dashboard/acme/domain?app=site">Settings</a>'));
  assert.ok(
    html.includes(
      '<span class="name">shop.acme.test</span><span class="runs">→ <a href="https://shop--acme.openpolsia.app" target="_blank" rel="noopener">shop--acme.openpolsia.app</a></span><span class="end">shop <span class="pill off">Pending</span><a href="/dashboard/acme/domain?app=shop">Settings</a>'
    )
  );
  assert.ok(html.includes('<li><span class="name">old-acme.test</span><span class="end">parked · renews 2027-03-01</span></li>'));
  assert.ok(!html.includes("star.test") && !html.includes("sandbox-acme.test") && !html.includes("other-parked.test"));
  assert.ok(html.includes('<h2>Repos</h2><ul class="rows"><li><span class="name"><a href="https://openpolsia.com/repo/acme/booking" target="_blank" rel="noopener">openpolsia.com/repo/acme/booking</a></span></li>'));
  assert.ok(!html.includes("secret-repo"));
  // Its live apps: one row each, the name to its live address (new tab), the address to copy
  assert.ok(
    html.includes(
      '<li><a class="name" href="https://pipeline--acme.openpolsia.app" target="_blank" rel="noopener">pipeline</a><span class="end">pipeline--acme.openpolsia.app</span></li><li><a class="name" href="https://shop--acme.openpolsia.app" target="_blank" rel="noopener">shop</a>'
    )
  );
  assert.ok(!html.includes("secret-app"));
  assert.ok(html.includes('<h2>Apps</h2><ul class="rows"><li><a class="name" href="https://crm.acme.test" target="_blank" rel="noopener">crm</a>'));
  assert.ok(html.includes('<li><a class="name" href="/dashboard/app/c1/draft/preview">draft</a><span class="end">preview</span></li>'), "only a preview: to our preview link");
  // The arrow to where an app runs: only for a domain not live yet
  assert.ok(!/www\.acme\.test<\/a><\/span><span class="runs">/.test(html) && !/crm\.acme\.test<\/a><\/span><span class="runs">/.test(html), "a live domain: no arrow");
  assert.equal((html.match(/class="runs"/g) || []).length, 1, "only the pending one");
  assert.ok(html.indexOf("<h2>Addresses</h2>") < html.indexOf("<h2>Apps</h2>") && html.indexOf("<h2>Apps</h2>") < html.indexOf("<h2>Repos</h2>"));
  assert.ok(!(await page("/dashboard/beta")).html.includes("<h2>Apps</h2>"), "no Apps card without a live app");
  assert.ok(html.includes("website, preview"));
  assert.ok(html.includes(">acme.openpolsia.app</a>") && html.includes("acme@openpolsia.app"));
  assert.ok(html.includes('<a href="/dashboard/acme/domain?app=site">Own domain</a>') && html.includes('<a href="/dashboard/acme/domains">Domains bought here</a><a href="/billing?company=acme">Billing</a>'));
  assert.ok(!html.includes("www.other.test"));
  const other = await page("/dashboard/other");
  assert.equal(other.status, 302);
  assert.equal(other.location, ORIGIN + "/dashboard");
});

await test("/dashboard/<company> is its slug (company-path.ts): the id or an old slug answers a GET with a 301 to the slug's path, query kept; a POST by id is served, not redirected; no such company 404", async () => {
  main.exec(`CREATE TABLE IF NOT EXISTS slug_hold (slug TEXT PRIMARY KEY, company_id TEXT NOT NULL, reason TEXT NOT NULL, held_until TEXT NOT NULL, created_at TEXT NOT NULL)`);
  main.exec(`CREATE TABLE IF NOT EXISTS slug_rename (company_id TEXT PRIMARY KEY, old_slug TEXT NOT NULL, base TEXT NOT NULL, n INTEGER, new_slug TEXT, renamed_at TEXT)`);
  const soon = new Date(Date.now() + 30 * 86400_000).toISOString();
  main.prepare(`INSERT INTO slug_hold (slug, company_id, reason, held_until, created_at) VALUES ('acme-old', 'c1', 'rename', ?, ?)`).run(soon, now);
  main.prepare(`INSERT INTO slug_rename (company_id, old_slug, base, new_slug, renamed_at) VALUES ('c3', 'beta_co', 'beta', 'beta', ?)`).run(now);
  try {
    // By its slug: the page
    for (const path of ["/dashboard/acme", "/dashboard/acme/domain?app=site", "/dashboard/acme/dpa"]) assert.equal((await page(path)).status, 200, path);
    // By its id or an old slug: 301 to the same path under the slug of now, with the query
    for (const [from, to] of [
      ["/dashboard/c1", "/dashboard/acme"],
      ["/dashboard/c1/", "/dashboard/acme/"],
      ["/dashboard/c1/domain?app=site&domain_cf=done", "/dashboard/acme/domain?app=site&domain_cf=done"],
      ["/dashboard/c1/domains?buy=acme.test&years=2", "/dashboard/acme/domains?buy=acme.test&years=2"],
      ["/dashboard/c1/tasks", "/dashboard/acme/tasks"],
      ["/dashboard/acme-old/domain?app=shop", "/dashboard/acme/domain?app=shop"],
      ["/dashboard/beta_co", "/dashboard/beta"],
      // Another founder's: to its slug too (slugs are public: its hosts, its email), then to /dashboard
      ["/dashboard/c2", "/dashboard/other"]
    ]) {
      const r = await call(from, { headers: { cookie: founder } });
      assert.equal(r.status, 301, from);
      assert.equal(r.headers.get("location"), to, from);
    }
    // HEAD as GET; signed out the same 301 (then sign-in under the slug)
    assert.equal((await call("/dashboard/c1", { method: "HEAD", headers: { cookie: founder } })).headers.get("location"), "/dashboard/acme");
    assert.equal((await call("/dashboard/c1")).headers.get("location"), "/dashboard/acme");
    const out = await call("/dashboard/acme");
    assert.equal(out.status, 302);
    assert.equal(new URL(out.headers.get("location")!).searchParams.get("next"), "/dashboard/acme");
    // A POST is never redirected (its body would go): served by the id, the slug and an old slug
    for (const path of ["/dashboard/c1", "/dashboard/acme", "/dashboard/acme-old"]) {
      const r = await call(path, { method: "POST", headers: sameSite, body: "x=1" });
      assert.equal(r.status, 200, path);
      assert.match(await r.text(), /<h1>Acme<\/h1>/, path);
    }
    // No company by that name (nor an id, nor an old slug, nor a hold that ended): 404, signed in or out
    main.prepare(`INSERT INTO slug_hold (slug, company_id, reason, held_until, created_at) VALUES ('acme-gone', 'c1', 'rename', ?, ?)`).run("2020-01-01T00:00:00.000Z", now);
    for (const path of ["/dashboard/nope", "/dashboard/nope/domain?app=site", "/dashboard/acme-gone", "/dashboard/%E0%A4%A"]) {
      assert.equal((await page(path)).status, 404, path);
      assert.equal((await call(path)).status, 404, path + " signed out");
    }
    // The page's own links: under the slug
    const { html } = await page("/dashboard/acme");
    assert.ok(!/href="\/dashboard\/c1[/"?#]/.test(html), "no link by the id");
  } finally {
    main.exec(`DROP TABLE slug_hold; DROP TABLE slug_rename`);
  }
});

await test("/dashboard/app/<company>/<app>/preview: anyone in the company to the app's preview address (from the DO); others 404; signed out to sign-in", async () => {
  const ok = await page("/dashboard/app/c1/draft/preview");
  assert.equal(ok.status, 302);
  assert.equal(ok.location, "https://draft--preview-tok123--acme.openpolsia.app");
  // A member of c1 too
  main.prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u31', 'Mem', 'mem@example.com', 1, ?, ?)`).run(now, now);
  main.prepare(`INSERT OR IGNORE INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u31', 'member', ?)`).run(now);
  const member = await page("/dashboard/app/c1/draft/preview", await sessionCookie("u31"));
  assert.equal(member.status, 302);
  assert.equal(member.location, "https://draft--preview-tok123--acme.openpolsia.app");
  // Not in the company: 404, the DO isn't asked
  const before = doFetches.length;
  for (const path of ["/dashboard/app/c2/draft/preview", "/dashboard/app/nope/draft/preview", "/dashboard/app/%E0%A4%A/draft/preview"]) assert.equal((await page(path)).status, 404, path);
  assert.equal(doFetches.length, before, "no DO call for someone outside the company");
  // No preview: back to the company's page
  const none = await page("/dashboard/app/c1/pipeline/preview");
  assert.equal(none.status, 302);
  assert.equal(none.location, ORIGIN + "/dashboard/acme");
  // Signed out: to sign in, then back here
  const out = await call("/dashboard/app/c1/draft/preview");
  assert.equal(out.status, 302);
  assert.ok(new URL(out.headers.get("location")!).pathname === "/sign-in");
});

await test("/mcp in a browser: signed in, 301 to /account#agents (query kept, never cached), where the connected agents are with Revoke (escaped, only the founder's) and the address to paste; signed out, the landing page as before", async () => {
  const res = await call("/mcp?ref=x", { headers: { cookie: founder, accept: "text/html,application/xhtml+xml" } });
  assert.deepEqual([res.status, res.headers.get("location"), res.headers.get("cache-control")], [301, "https://openpolsia.com/account?ref=x#agents", "no-store"]);
  assert.equal((await call("/mcp", { headers: { cookie: founder, accept: "text/html" } })).headers.get("location"), "https://openpolsia.com/account#agents");
  const { status, html } = await page("/account");
  assert.equal(status, 200);
  assert.match(html, /<div class="card" id="agents"><h2>Connected agents<\/h2>/);
  assert.ok(html.indexOf('id="agents"') < html.indexOf("<h2>About you</h2>"), "near the top");
  assert.ok(html.includes("Claude &lt;script&gt;alert(1)&lt;/script&gt;") && !html.includes("<script>alert(1)"));
  assert.ok(!html.includes("Someone else"), "another user's agent isn't listed");
  assert.match(html, /data-grant="g1" onclick="revoke\(this\)">Revoke<\/button>/);
  assert.match(html, /used 2026-12-05/);
  assert.match(html, /fetch\('\/api\/mcp\/grants\/' \+ encodeURIComponent\(id\) \+ '\/revoke'/);
  assert.ok(html.includes('value="https://openpolsia.com/mcp"'));
  assert.match(html, /<ul class="opts ais"><li><a class="opt" href="\/add\/claude">[\s\S]*?<li><a class="opt" href="\/add\/grok-bot">[\s\S]*?<li><a class="opt" href="\/start\/interview\/chatgpt" target="_blank" rel="noopener">[\s\S]*?<\/ul><input class="url"/, "/start's three AIs");
  assert.ok(html.includes('<a class="other" href="/agents">Other AIs</a>') && !html.includes(alsoWorksIn()), "Other AIs, no \"Also works in\" row");
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(js);
  assert.match(accountPageHTML({ email: "x", grants: [], approvals: 0 }), /None yet\./);
  // Signed out, or a session that isn't one: the landing page, as before
  for (const cookie of [undefined, "__Secure-better-auth.session_token=nope"]) {
    const out = await call("/mcp", { headers: { accept: "text/html", ...(cookie ? { cookie } : {}) } });
    assert.equal(out.status, 200);
    assert.equal(await out.text(), mcpHtml);
  }
});

await test("/mcp for MCP clients, also with the founder's cookie: unchanged (POST 401 with WWW-Authenticate, SSE GET 405, OPTIONS 204, a bearer token checked)", async () => {
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  for (const cookie of [undefined, founder]) {
    const c = cookie ? { cookie } : {};
    const post = await call("/mcp", { method: "POST", headers: { ...c, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: init });
    assert.equal(post.status, 401);
    assert.match(String(post.headers.get("www-authenticate")), /^Bearer resource_metadata="https:\/\/openpolsia\.com\/\.well-known\/oauth-protected-resource"/);
    assert.equal(((await post.json()) as any).error, "unauthorized");
    const bad = await call("/mcp", { method: "POST", headers: { ...c, authorization: "Bearer nope", "content-type": "application/json" }, body: init });
    assert.equal(bad.status, 401);
    assert.equal(((await bad.json()) as any).error, "invalid_token");
    const sse = await call("/mcp", { headers: { ...c, accept: "text/event-stream" } });
    assert.equal(sse.status, 405);
    assert.equal(sse.headers.get("allow"), "POST, OPTIONS");
    // A browser-like Accept that also asks for an event stream: the MCP side
    assert.equal((await call("/mcp", { headers: { ...c, accept: "text/html, text/event-stream" } })).status, 405);
    assert.equal((await call("/mcp", { method: "OPTIONS", headers: c })).status, 204);
  }
});

await test("Revoke on /account: the founder's own grant only (same-site writes); Revoke all: the listed ones of theirs, one POST", async () => {
  assert.equal((await call("/api/mcp/grants/g2/revoke", { method: "POST", headers: sameSite })).status, 404, "another user's grant");
  assert.equal((await call("/api/mcp/grants/g1/revoke", { method: "POST", headers: { cookie: founder, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call("/api/mcp/grants/g1/revoke", { method: "POST", headers: sameSite })).status, 200);
  assert.ok(q(`SELECT revoked_at FROM mcp_grant WHERE id = 'g1'`)[0].revoked_at);
  assert.equal(q(`SELECT revoked_at FROM mcp_grant WHERE id = 'g2'`)[0].revoked_at, null);
  assert.match((await page("/account")).html, /None yet\./);
  // Revoke all: three of one client in one row, then gone with one POST (another user's left alone)
  for (const id of ["g3", "g4", "g5"]) grant(id, "u1", "Claude");
  grant("g6", "u2", "Claude");
  const three = (await page("/account")).html;
  assert.match(three, /<li class="grp"><details><summary><span class="name">Claude ×3<\/span><span class="end">last used 2026-12-05<\/span><\/summary>/);
  assert.equal((three.match(/>Revoke<\/button>/g) || []).length, 3);
  assert.match(three, /data-grants="g[345] g[345] g[345]" onclick="revokeAll\(this\)">Revoke all<\/button>/);
  const all = (ids: unknown, headers: Record<string, string> = sameSite) => call("/api/mcp/grants/revoke", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ ids }) });
  assert.equal((await all(["g3"], { cookie: founder, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await all(["g3"], { "sec-fetch-site": "same-origin" })).status, 401);
  assert.equal((await all([])).status, 400);
  assert.equal((await all(["g6"])).status, 404, "another user's grant");
  const done = await all(["g3", "g4", "g5", "g6"]);
  assert.deepEqual([done.status, await done.json()], [200, { ok: true, revoked: 3 }]);
  assert.deepEqual(q(`SELECT id FROM mcp_grant WHERE id IN ('g3', 'g4', 'g5', 'g6') AND revoked_at IS NULL`), [{ id: "g6" }]);
  assert.match((await page("/account")).html, /None yet\./);
});

await test("/account: Export my data and Delete my account, each a button for the emailed-link POSTs (no other way), Delete red and apart; signed out to sign-in", async () => {
  const { status, html } = await page("/account");
  assert.equal(status, 200);
  assert.match(html, /<h1>Account<\/h1>/);
  assert.match(html, /onclick="account\(this, '\/api\/account\/export', [^"]*\)">Export my data<\/button><span class="hint" id="export-line">We email you a link to download a copy of your data\.<\/span>/);
  assert.match(html, /<div class="card danger"><div class="act"><button type="button" class="red" [^>]*onclick="account\(this, '\/api\/account\/delete-link', [^"]*\)">Delete my account<\/button><span class="hint" id="delete-line">We email you a link to confirm\. Nothing is deleted before you do\.<\/span>/);
  assert.ok(!/\/account\/(export|delete)\//.test(html), "no export or delete link on the page itself");
  // (the personal socials' icons: no text)
  const buttons = [...html.replace(menuOf(html), "").matchAll(/<button[^>]*>([^<]*)/g)].map((m) => m[1]).filter(Boolean);
  assert.deepEqual(buttons, ["Edit", "Save", "Cancel", "Export my data", "Delete my account"], "About you's, then these two (Log out is in the menu)");
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(js);
  // Signed out: Google sign-in, back to /account
  const out = await call("/account");
  assert.equal(out.status, 302);
  assert.match(String((await viaGoogle(out)).headers.get("location")), /^https:\/\/accounts\.google\.com\//);
  assert.ok(String(q(`SELECT value FROM verification`).at(-1).value).includes('"/account"'));
  // Its POSTs (account-routes.ts): signed out 401, cross-site 403; nothing sent or deleted
  for (const path of ["/api/account/export", "/api/account/delete-link"]) {
    assert.equal((await call(path, { method: "POST" })).status, 401, path);
    assert.equal((await call(path, { method: "POST", headers: { cookie: founder, "sec-fetch-site": "cross-site" } })).status, 403, path);
    assert.equal((await call(path, { method: "POST", headers: { cookie: founder, origin: "https://evil.example" } })).status, 403, path);
  }
  assert.ok(q(`SELECT id FROM "user" WHERE id = 'u1'`).length === 1, "the account is still there");
  // /account takes no other method (no shortcut)
  assert.equal((await call("/account", { method: "POST", headers: sameSite })).status, 404);
});

await test("Log out: a same-origin POST to /sign-out ends the session and goes to the landing page; a GET or a cross-site POST signs nobody out", async () => {
  const cookie = await sessionCookie("u1");
  const sessions = () => q(`SELECT id FROM session WHERE userId = 'u1'`).length;
  const n = sessions();
  const get = await call("/sign-out", { headers: { cookie } });
  assert.equal(get.status, 302);
  assert.equal(get.headers.get("location"), ORIGIN + "/dashboard");
  assert.equal((await call("/sign-out", { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call("/sign-out", { method: "POST", headers: { cookie, origin: "https://evil.example" } })).status, 403);
  assert.equal(sessions(), n, "still signed in");
  assert.equal((await page("/account", cookie)).status, 200);
  const res = await call("/sign-out", { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin" } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), ORIGIN + "/");
  assert.ok(res.headers.getSetCookie().some((c) => /better-auth\.session_token=;/.test(c) && /Max-Age=0/i.test(c)), "the cookie cleared");
  assert.equal(sessions(), n - 1, "the session row gone");
  assert.equal((await page("/account", cookie)).status, 302, "signed out now");
});

await test("Use another account: the same Log out, then the sign-in page with Google's account chooser; another then is the landing page", async () => {
  const form = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
  for (const [body, to] of [
    ["then=sign-in", ORIGIN + "/sign-in?next=%2Fdashboard&switch=1"],
    ["then=https%3A%2F%2Fevil.example", ORIGIN + "/"],
    ["then=sign-in&x=" + "a".repeat(300), ORIGIN + "/"]
  ]) {
    const cookie = await sessionCookie("u1");
    const res = await call("/sign-out", { method: "POST", headers: { cookie, ...form }, body });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), to, body.slice(0, 40));
    assert.equal((await page("/account", cookie)).status, 302, "signed out");
  }
  // The cross-site rule as for Log out
  const cookie = await sessionCookie("u1");
  assert.equal((await call("/sign-out", { method: "POST", headers: { cookie, ...form, "sec-fetch-site": "cross-site" }, body: "then=sign-in" })).status, 403);
  assert.equal((await page("/account", cookie)).status, 200, "still signed in");
  // Signed out on the sign-in page: its Google button asks for the chooser
  const html = await (await call("/sign-in?next=%2Fdashboard&switch=1")).text();
  assert.match(html, /<input type="hidden" name="next" value="\/dashboard"><input type="hidden" name="switch" value="1"><input type="hidden" name="agreed" value="1">[^]*?<button type="submit" class="google"/);
});

await test("the billing page and the domain pages carry the same menu (Billing / Companies marked)", async () => {
  const sales = domainSalesPageHTML({ company: { id: "c1", name: "Acme", slug: "acme" }, regs: [], email: "founder@example.com" });
  assert.ok(menuOf(sales).includes('<a class="opn-l" href="/dashboard" aria-current="page">Companies</a>') && sales.includes(">founder@example.com</span>"));
  assert.ok(sales.includes('<a href="/dashboard/acme">Acme</a>'));
  const msg = billingMessageHTML("Signed out", "Sign in.");
  assert.ok(menuOf(msg).includes('<a class="opn-l" href="/billing" aria-current="page">Billing</a>') && !msg.includes("Log out"));
});

await test("signed out: /dashboard pages go to the sign-in page, whose Google sign-in comes back to the same address (query kept)", async () => {
  for (const path of ["/dashboard", "/dashboard/acme?payments=connected", "/dashboard/acme/domain?app=site&domain_cf=done"]) {
    const before = q(`SELECT value FROM verification`).length;
    const out = await call(path);
    assert.equal(new URL(out.headers.get("location")!).searchParams.get("next"), path, "the sign-in page keeps where to come back to");
    assert.equal(q(`SELECT value FROM verification`).length, before, "no sign-in state before a button is clicked");
    const res = await viaGoogle(out);
    assert.equal(res.status, 302, path);
    assert.match(String(res.headers.get("location")), /^https:\/\/accounts\.google\.com\//, path);
    const rows = q(`SELECT value FROM verification`);
    assert.equal(rows.length, before + 1, "one sign-in state");
    assert.ok(String(rows[rows.length - 1].value).includes(JSON.stringify(path).slice(1, -1)), `${path}: the state keeps where to come back to`);
  }
});

// ---------- Return addresses into /dashboard ----------

await test("Stripe Checkout and the billing portal come back to /dashboard; /dashboard says what happened in one line", async () => {
  // The return address of both (the portal in worker.ts, the billing tool in mcp-account.ts)
  const workerSrc = readFileSync(join(ROOT, "src/worker.ts"), "utf8");
  const accountSrc = readFileSync(join(ROOT, "src/mcp/mcp-account.ts"), "utf8");
  assert.match(workerSrc, /const returnUrl = url\.origin \+ "\/dashboard";/);
  assert.match(accountSrc, /const returnUrl = state\.origin \+ "\/dashboard";/);
  const ok = await page("/dashboard?billing=success");
  assert.equal(ok.status, 200);
  assert.match(ok.html, /<p class="notice">Subscribed\. Thank you\.<\/p>/);
  assert.match((await page("/dashboard?billing=cancelled")).html, /<p class="notice">Checkout cancelled\. Nothing was charged\.<\/p>/);
  // The portal's return: no notice
  assert.ok(!(await page("/dashboard")).html.includes('class="notice"'));
});

await test("Stripe's onboarding return and refresh (/api/company/:id/stripe/onboard): back to /dashboard/:slug, the company's page with its line", async () => {
  const res = await call("/api/company/c1/stripe/onboard", { headers: { cookie: founder } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), ORIGIN + "/dashboard/acme");
  assert.equal((await page("/dashboard/acme")).status, 200);
  assert.match((await page("/dashboard/acme?payments=connected")).html, /<p class="notice">Stripe: live payments are set up\.<\/p>/);
  assert.match((await page("/dashboard/acme?payments=error")).html, /<p class="notice">Stripe's verification didn't open\. Ask Claude to run setupPayments again\.<\/p>/);
  // Another founder's company: not theirs to onboard
  assert.equal((await call("/api/company/c2/stripe/onboard", { headers: { cookie: founder } })).status, 404);
  // Signed out (the onboarding reminder's link): on to Google's sign-in, back here after; a POST stays 401
  const out = await call("/api/company/c1/stripe/onboard");
  assert.equal(out.status, 302);
  assert.equal(new URL((await viaGoogle(out)).headers.get("location") || "").hostname, "accounts.google.com");
  assert.equal((await call("/api/company/c1/stripe/onboard", { method: "POST", body: "{}" })).status, 401);
});

await test("Get paid's POST to Stripe's form: a country Stripe doesn't take is refused before anything; a company selling through its owner's own Stripe account gets no second one unless asked", async () => {
  const post = (body: object) => call("/api/company/c1/stripe/onboard", { method: "POST", headers: { ...sameSite, "content-type": "application/json" }, body: JSON.stringify(body) });
  const no = await post({ country: "CM" });
  assert.equal(no.status, 400);
  assert.match(((await no.json()) as any).error, /Stripe doesn't take businesses in Cameroon yet/);
  assert.match(((await (await post({ country: "PR" })).json()) as any).error, /For Puerto Rico, choose United States/);
  assert.equal((await post({})).status, 400, "no country: none made");
  assert.equal(q("SELECT * FROM stripe_account").length, 0);
  // "Stripe once per founder": the company sells through the owner's own account
  main.prepare("INSERT INTO stripe_owner_account (account_id, user_id, seller, first_company_id, charges_enabled, created_at, updated_at) VALUES ('acct_own', 'u1', 'Acme Ltd', 'c1', 1, ?, ?)").run(now, now);
  main.prepare("INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at) VALUES ('c1', 'acct_own', 'u1', ?)").run(now);
  const shared = await post({ country: "NL" });
  assert.equal(shared.status, 409);
  assert.match(((await shared.json()) as any).error, /takes payments through your own Stripe account/);
  assert.equal(q("SELECT * FROM stripe_account").length, 0);
  main.exec("DELETE FROM stripe_shared_company; DELETE FROM stripe_owner_account");
  // Get paid, a first visit with no country kept: this visit's country is said, and Stripe's form waits for the click; kept after
  main.exec(`UPDATE "user" SET country = NULL WHERE id = 'u1'`);
  const first = await call("/get-paid?company=c1", { headers: { cookie: founder }, cf: { country: "DE" } });
  const html = await first.text();
  assert.equal(first.status, 200);
  assert.match(html, /id="gpc" value="DE"><span class="gpc">Stripe account in Germany · /);
  assert.doesNotMatch(html, /data-go="1"/);
  assert.equal(q(`SELECT country FROM "user" WHERE id = 'u1'`)[0].country, "DE", "kept after the page");
  // The next visit: a kept country, so straight on
  assert.match(await (await call("/get-paid?company=c1", { headers: { cookie: founder }, cf: { country: "FR" } })).text(), /data-go="1"><input type="hidden" name="country" id="gpc" value="DE">/);
  // One account for all companies they run alone: only the owner, only with their passkey (then back to Get paid)
  const owner = (company: string) => call("/api/get-paid/owner", { method: "POST", headers: { ...sameSite, "content-type": "application/json" }, body: JSON.stringify({ company, seller: "Ada Founder" }) });
  assert.equal((await owner("c2")).status, 404);
  // Someone else is or was in it: no account for all from it (the MCP's rule)
  notAlone.add("c1");
  const others = await owner("c1");
  assert.deepEqual([others.status, ((await others.json()) as any).error], [409, "Somebody else is or was in this company: use the account of one only you are in."]);
  notAlone.delete("c1");
  const ask = await owner("c1");
  assert.equal(ask.status, 403);
  const asked = (await ask.json()) as any;
  assert.deepEqual([asked.verify, asked.purpose], ["/approvals/verify?next=%2Fget-paid%3Fcompany%3Dc1", "owner-account"]);
  const cross = await call("/api/get-paid/owner", { method: "POST", headers: { cookie: founder, "sec-fetch-site": "cross-site", "content-type": "application/json" }, body: JSON.stringify({ company: "c1", seller: "x" }) });
  assert.deepEqual([cross.status, ((await cross.json()) as any).error], [403, "Cross-site request blocked"]);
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
  assert.match(String((await viaGoogle(out)).headers.get("location")), /^https:\/\/accounts\.google\.com\//);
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
  assert.ok(!html.includes("<script>x") && !/<img(?! class="av" src="https:\/\/lh3\.googleusercontent\.com\/)/.test(html), "nothing from the URL (the founder's own picture only)");
  assert.equal(movedNotice(new URLSearchParams("domain_cf=%3Cb%3E")), "Connect with Cloudflare didn't finish. Ask Claude for a new link.");
  assert.equal(movedNotice(new URLSearchParams("")), null);
});

await test("/dashboard/:slug/domain stays the domain page: Cloudflare's result and the replace question, email on the domain and its takeover", async () => {
  // Back from Cloudflare with a waiting question (state): the page and its script, which asks /pending
  const back = await page("/dashboard/acme/domain?app=site&env=production&domain_cf=ask&state=s123");
  assert.equal(back.status, 200);
  assert.match(back.html, /<h1>Website<small>domains<\/small><\/h1>/);
  assert.ok(back.html.includes('<div class="card"><h2>Address</h2><div class="domain-panel" data-company="c1" data-app="site" data-env="production"'), "the address panel in its card");
  assert.ok(back.html.includes("/api/domains/cloudflare/pending?state="), "the replace question is asked from the page");
  assert.ok(back.html.includes("q.get('domain_cf')"), "the result is read from the address");
  // The website's page has the email section (mail_cf results land here)
  assert.match(back.html, /Email from hello@yourdomain/);
  // The email records' takeover link (setupMailDomain over MCP) comes back here
  const claim = await call("/api/domains/cloudflare/mail-claim?company=c1&domain=example.com&local=hello", { headers: { cookie: founder } });
  assert.equal(claim.status, 302);
  const to = new URL(String(claim.headers.get("location")));
  assert.equal(to.pathname, "/dashboard/acme/domain");
  assert.equal(to.searchParams.get("app"), "site");
  assert.ok(to.searchParams.get("mail_cf"));
  assert.equal((await page(to.pathname + to.search)).status, 200);
  // An unknown app: back to /dashboard/:slug (the company's page)
  const unknown = await page("/dashboard/acme/domain?app=nope");
  assert.equal(unknown.location, ORIGIN + "/dashboard/acme");
  // Another founder's company: to /dashboard, nothing of it shown
  const other = await page("/dashboard/other/domain?app=site");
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
  // Its sign-in link: the dashboard
  assert.ok(mcpHtml.includes('<a class="sh-cta" href="/sign-in?way=nav-signin" data-sign-in>Sign in</a>'));
});

await test("the public pages (docs too): no start or chat on the dashboard, no AI credits; pricing has the fee and no plan", async () => {
  for (const name of ["", "pricing", "terms", "privacy", "docs"]) {
    const res = await call("/" + name);
    assert.equal(res.status, 200, name);
    const html = await res.text();
    assert.ok(html.length > 500, name);
    assert.ok(!/href="\/new"/.test(html), `${name}: no link to the old start page`);
    assert.ok(!/href="\/about"/.test(html), `${name}: no link to the About page`);
  }
  // Before the fee switch (FEE_FLAT_FROM and STRIPE_TAX unset): every public page says pricing v3 with the brackets, and no plan price
  const saved = { key: env.STRIPE_SECRET_KEY, flat: env.FEE_FLAT_FROM, tax: env.STRIPE_TAX };
  env.STRIPE_SECRET_KEY = "sk_test_pre_switch";
  try {
    const paths = ["/", "/pricing", "/terms", "/privacy", "/docs", ...Object.keys(GUIDE_PAGES)];
    for (const path of paths) {
      for (const host of ["openpolsia.com", "firmkit.ai"]) {
        const res = await call(`https://${host}${path}`);
        assert.equal(res.status, 200, `${host}${path}`);
        const html = await res.text();
        // The brand comes from the hostname (worker.ts): Firmkit's pages are Firmkit's
        if (host === "firmkit.ai" && path === "/pricing") assert.ok(/Firmkit/.test(html) && !/Open Polsia/.test(html), "firmkit.ai renders in Firmkit's brand");
        const at = `${host}${path}`;
        assert.ok(!html.includes("{{") && !html.includes("<!--if:"), `${at}: no marker left`);
        // /capabilities quotes other products' prices (Vercel Pro is $20); our own are checked on the other pages
        if (path !== "/capabilities") assert.ok(!/US\$20|\$20 (<small>)?per company/.test(html), `${at}: no $20 plan`);
        assert.ok(!/\$10 (a month )?(of apps|included)|\$10 a month included/.test(html), `${at}: no $10 included`);
        // /terms and /privacy from 21 December 2026 are the version that names the flat fee (§4), whatever the switches
        if (!/^\/(terms|privacy)$/.test(path)) assert.ok(!/10% of each|flat 10%|at least €0\.30|Talk to us for a lower rate/.test(html), `${at}: no flat fee`);
        // /terms from 21 December 2026 say how VAT works (§10), also before we collect it
        if (path !== "/terms") assert.ok(!/excl\. VAT|reverse charge|plus VAT where applicable/.test(html), `${at}: no VAT`);
      }
    }
    const pricing = await (await call("/pricing")).text();
    assert.match(pricing, /<meta name="description" content="Open Polsia pricing: companies are free; a monthly top-up of usage credit/);
    assert.ok(!/US\$50|per company \/ month|3-day free trial/.test(pricing), "no plan price, no trial");
    assert.match(pricing, /<p>By your company's revenue in a calendar month: 20% of the first €100, 10% up to €1,000, 7\.5% up to €10,000, 5% above \(€150 in a month: €25\)\./);
    assert.match(pricing, /<summary>Which currency\?<\/summary><p>All prices are in US dollars\. The fee on sales is counted in euros\.<\/p>/);
    // /terms from 21 December 2026: the version 2027-02-01 (terms-versions.ts), the same text whatever the switches
    const terms = await (await call("/terms")).text();
    assert.match(terms, /<strong>Our fee<\/strong> is 10% of each payment a company takes, at least €0\.30/);
    assert.match(terms, /<strong>VAT\.<\/strong> Our prices exclude VAT\./);
    for (const [path, re] of [
      ["/payments", /By monthly revenue: 20% of the first €100, 10% up to €1,000, 7\.5% up to €10,000, 5% above; Stripe's fees included/],
      ["/alternatives/polsia", /Companies free\. Usage above \$\d+ a month at cost \+ 10%/],
      ["/alternatives/polsia", /On sales: 20% of the first €100 a month, 10% up to €1,000, 7\.5% up to €10,000, 5% above; Stripe's fees included/],
      ["/claude", /Companies are free\. Usage above \$\d+ a month is paid from your wallet at cost \+ 10%/]
    ] as [string, RegExp][]) {
      assert.ok(GUIDE_PAGES[path], `${path} is a page`);
      assert.match(await (await call(path)).text(), re, path);
    }
  } finally {
    env.STRIPE_SECRET_KEY = saved.key;
    env.FEE_FLAT_FROM = saved.flat;
    env.STRIPE_TAX = saved.tax;
  }
  const pricing = await (await call("/pricing")).text();
  assert.ok(!/per company \/ month/.test(pricing) && !pricing.includes("{{"));
  assert.match(pricing, /No card needed/);
  assert.ok(!/AI credits?/i.test(pricing), "no AI credits");
  assert.ok(!/AI employee|chat with/i.test(pricing), "no company AI");
  assert.ok(!pricing.includes('href="/dashboard">Start'), "no trial button on the dashboard");
  // Pricing and the landing page: the site's header and footer by their markers (site-chrome.ts), the GitHub pill with its count in the footer
  const pill = (html: string) => html.match(/<a class="sf-gh"[\s\S]*?<\/a>/)?.[0];
  for (const html of [pricing, mcpHtml]) {
    assert.ok(html.includes('<header class="sh">') && html.includes('<footer class="sf">'));
    assert.ok(pill(html)?.includes('href="https://github.com/janwilmake/openpolsia"') && pill(html)!.includes('id="gh-stars"') && html.includes('fetch("/api/github-stars")'));
  }
  const raw = readFileSync(join(ROOT, "public/mcp.html"), "utf8");
  assert.ok(raw.includes("<!--site:header-->") && raw.includes("<!--site:footer-->") && !/<(nav|header|footer)[\s>]/.test(raw));
});

await test("/vs/polsia: gone, a 301 to /alternatives/polsia (the query kept)", async () => {
  for (const [path, to] of [["/vs/polsia", "/alternatives/polsia"], ["/vs/polsia?ref=x", "/alternatives/polsia?ref=x"]]) {
    const res = await call(path);
    assert.equal(res.status, 301, path);
    assert.equal(res.headers.get("location"), ORIGIN + to);
  }
  assert.equal((await call("/alternatives/polsia")).status, 200);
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
    delete: async (k: string | string[]) => [k].flat().map((x) => kv.delete(x)).some(Boolean),
    list: async (o: { limit?: number } = {}) => new Map([...kv].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, o.limit)),
    // (as at our compatibility date: the alarm stays)
    deleteAll: async () => {
      kv.clear();
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) db.exec(`DROP TABLE "${t.name}"`);
    },
    deleteAlarm: async () => void (alarm = null),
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
    near: { retry() {} },
    sourceCheck() {},
    nextCronAt: () => nextCron,
    startDueCrons: async () => {
      runs.crons++;
      return { tick: "ok", done: Promise.resolve() };
    },
    flushLogs: () => {},
    writeHeld: () => {},
    sweepRetiredFacets: () => {},
    mirrorUsageNow: async () => {},
    stopObjects: async () => {},
    sweepObjects: async () => {},
    sweepPending: () => false,
    resumeCrons: () => {},
    hasApps: () => withApps,
    // (deciding a card)
    cardActions: () => ({}),
    ownDomains: async () => ({}),
    knownOwnDomains: () => ({}),
    stripe: {},
    // No bulk import running (import-jobs.ts)
    importJobTick: async () => {},
    importJobNextAt: () => null,
    // No newsletter being sent (newsletter.ts)
    newsletter: { tick: async () => {}, nextAt: () => null }
  };
  return { d, runs, waits };
}
const sqlRows = (st: ReturnType<typeof doStorage>, qs: string, ...a: any[]) => [...st.sql.exec(qs, ...a)] as any[];
const doReq = (d: any, path: string, method = "POST", body: unknown = {}) =>
  d.fetch(new Request("https://do" + path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) }));

await test("deleting a company: its last email counts go to D1 first; D1 failing doesn't stop the delete", async () => {
  for (const m of ["0124_mail_record", "0131_mail_replies"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const error = console.error;
  for (const down of [false, true]) {
    const st = doStorage();
    const { d } = makeDO(st);
    await doReq(d, "/init", "POST", { method: "describe", companyId: "c1", companyName: "Acme", companySlug: "acme" });
    recordSent(st.sql, { resendId: "re_1", kind: "app", domain: "", to: "a@x.example" });
    st.sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES ('2026-12-01', 'mail', 1)");
    let destroyed = 0;
    let asked = 0;
    let wiped = 0;
    d._apps.destroyAll = () => void destroyed++;
    d.trash = async () => ({ purgeAll: async () => {} });
    d.deleteEverything = async () => void wiped++;
    d.evalKnown = null;
    const fail = async () => Promise.reject(new Error("D1 down"));
    d.env = { DB: { prepare: (q: string) => (asked++, down ? { bind: () => ({ first: fail, all: fail, run: fail }) } : DB.prepare(q)), batch: (l: any[]) => (down ? fail() : DB.batch(l)) } };
    if (down) console.error = () => {};
    const res = await doReq(d, "/destroy", "DELETE").finally(() => (console.error = error));
    assert.equal(res.status, 200, `down: ${down}`);
    assert.deepEqual([destroyed, wiped, asked > 0], [1, 1, true], `down: ${down}`);
    for (const t of ["mail_sent", "mail_day", "mail_quota"]) assert.equal(sqlRows(st, `SELECT COUNT(*) AS n FROM ${t}`)[0].n, 0, t);
    if (!down) assert.equal((main.prepare("SELECT SUM(sent) AS n FROM mail_record_day WHERE company_id = 'c1'").get() as any).n, 1);
  }
});

await test("the company DO copies its production visitors and form posts per day to D1 for /dashboard (since last month's 1st the first time, then yesterday and today), at most every few minutes", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "c1", companyName: "Acme", companySlug: "acme" });
  d.ensureAnalyticsReady();
  const now = Date.now();
  const day = (ago: number) => new Date(now - ago * 86_400_000).toISOString().slice(0, 10);
  const lastMonth = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const before = new Date(Date.parse(lastMonth) - 86_400_000).toISOString().slice(0, 10);
  st.sql.exec("DELETE FROM an_day");
  st.sql.exec("INSERT INTO an_day (app, env, day, visitors, forms) VALUES ('site', 'production', ?, 10, 1)", day(0));
  st.sql.exec("INSERT INTO an_day (app, env, day, visitors, forms) VALUES ('shop', 'production', ?, 5, 0)", day(0));
  st.sql.exec("INSERT INTO an_day (app, env, day, visitors, forms) VALUES ('site', 'preview', ?, 99, 9)", day(0));
  st.sql.exec("INSERT INTO an_day (app, env, day, visitors, forms) VALUES ('site', 'production', ?, 7, 2)", lastMonth);
  st.sql.exec("INSERT INTO an_day (app, env, day, visitors, forms) VALUES ('site', 'production', ?, 70, 20)", before);
  main.prepare(`INSERT INTO company_traffic_day (company_id, day, visitors, signups, updated_at) VALUES ('c1', ?, 1, 1, 'x')`).run(before);
  try {
    d.flushAnalytics();
    await d.trafficRun;
    const rows = () => q(`SELECT day, visitors, signups FROM company_traffic_day WHERE company_id = 'c1' ORDER BY day`);
    assert.deepEqual(rows(), [
      { day: lastMonth, visitors: 7, signups: 2 },
      { day: day(0), visitors: 15, signups: 1 }
    ], "production only, summed over the apps; older than last month's 1st gone");
    // Within a few minutes: not again
    st.sql.exec("UPDATE an_day SET visitors = 20 WHERE app = 'site' AND env = 'production' AND day = ?", day(0));
    d.flushAnalytics();
    assert.equal(d.trafficRun, null);
    assert.equal(rows()[1].visitors, 15);
    // Later: yesterday and today
    d.trafficSyncedAt = 0;
    d.flushAnalytics();
    await d.trafficRun;
    assert.equal(rows()[1].visitors, 25);
  } finally {
    main.exec(`DELETE FROM company_traffic_day`);
  }
});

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

await test("the company DO: a copy of someone's own mailbox is stored with its mailbox (copy_of) as inbound-mail.ts decided it; nothing is learned or guessed", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "c1", companyName: "Acme", companySlug: "acme" });
  const store = async (from: string, copy?: unknown) => (await (await doReq(d, "/emails", "POST", { subject: "Price?", body: "x", from_addr: from, to_addr: "acme@openpolsia.app", origin: "external", needs_reply: false, ...(copy ? { copy } : {}) })).json()) as any;
  assert.deepEqual((await store("buyer@shop.example", { of: "You <you@theirco.com>", sent: false })).copy, { of: "you@theirco.com", sent: false });
  assert.deepEqual((await store("you@theirco.com", { of: "you@theirco.com", sent: true })).copy, { of: "you@theirco.com", sent: true });
  // No mailbox given, or not an address: not a copy (the old shape with recipients is ignored)
  assert.equal((await store("other@shop.example", { recipients: ["x@y.example"], team: [], domains: [] })).copy, undefined);
  assert.equal((await store("other@shop.example", { of: "not an address", sent: true })).copy, undefined);
  assert.equal((await store("other@shop.example")).copy, undefined);
  assert.deepEqual(sqlRows(st, "SELECT copy_of FROM email ORDER BY rowid").map((x) => x.copy_of), ["you@theirco.com", "you@theirco.com", null, null, null]);
});

await test("the company DO: its repos (each with the app whose folder it mirrors) and its apps (live, only a preview, or a redirect) to D1 after a request when they changed (A to Z), not again when unchanged; none after /destroy", async () => {
  const st = doStorage();
  const { d, waits } = makeDO(st);
  await d.ensureInit();
  await st.put({ companyId: "r1", companySlug: "repos", companyName: "Repos" });
  const now = new Date().toISOString();
  // Repos: zeta mirrors the crm app's folder, alpha all files
  for (const [n, folder] of [["zeta", "apps/crm"], ["alpha", ""]]) st.sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at) VALUES (?, ?, ?, '', ?)", n, "r1--" + n, folder, now);
  // Apps: live ones and ones with only a preview (not turned off, not the website)
  const app = (name: string, live: boolean, disabled = false, preview = false) =>
    st.sql.exec(
      "INSERT INTO app (name, folder, kind, created_at, production_version, preview_version, disabled_at) VALUES (?, ?, 'static', ?, ?, ?, ?)",
      name,
      "apps/" + name,
      now,
      live ? "v1" : null,
      preview ? "p1" : null,
      disabled ? now : null
    );
  app("pipeline", true);
  app("crm", true);
  app("draft", false);
  app("beta", false, false, true);
  app("off", true, true);
  app("site", true);
  // A redirect (openpolsia.json "redirect"): its live version says so
  app("www", true);
  st.sql.exec("UPDATE app SET production_version = 'vr' WHERE name = 'www'");
  st.sql.exec("INSERT INTO app_version (id, app, env, kind, hash, created_at, config) VALUES ('vr', 'www', 'production', 'static', 'h', ?, ?)", now, JSON.stringify({ redirect: "https://repos.test" }));
  const rows = () => q(`SELECT name FROM company_repo WHERE company_id = 'r1' ORDER BY name`).map((r) => r.name);
  const apps = () => q(`SELECT name FROM company_app WHERE company_id = 'r1' ORDER BY name`).map((r) => r.name);
  const settle = async () => {
    while (waits.length) await Promise.all(waits.splice(0));
  };
  await doReq(d, "/nothing-here", "GET");
  await settle();
  assert.deepEqual(rows(), ["alpha", "zeta"]);
  assert.deepEqual(q(`SELECT name, app FROM company_repo WHERE company_id = 'r1' ORDER BY name`), [{ name: "alpha", app: null }, { name: "zeta", app: "crm" }], "each repo with the app whose folder it mirrors");
  assert.deepEqual(apps(), ["beta", "crm", "pipeline", "site", "www"], "no draft without a version, no turned-off app; the website on its own row");
  assert.deepEqual(
    q(`SELECT name, live FROM company_app WHERE company_id = 'r1' ORDER BY name`).map((r) => [r.name, r.live]),
    [["beta", 0], ["crm", 1], ["pipeline", 1], ["site", 1], ["www", 2]],
    "beta: only a preview; www: a redirect; site: the live website"
  );
  // Unchanged: no D1 write
  const batch = DB.batch;
  let batches = 0;
  (DB as any).batch = (l: any[]) => (batches++, batch.call(DB, l));
  try {
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 0, "unchanged: not written again");
    st.sql.exec("DELETE FROM repo WHERE name = 'zeta'");
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 1);
    assert.deepEqual(rows(), ["alpha"]);
    // An app turned off: gone from D1
    st.sql.exec("UPDATE app SET disabled_at = ? WHERE name = 'crm'", now);
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 2);
    assert.deepEqual(apps(), ["beta", "pipeline", "site", "www"]);
    assert.deepEqual(q(`SELECT name, app FROM company_repo WHERE company_id = 'r1' ORDER BY name`), [{ name: "alpha", app: null }]);
    // The website: only a preview (0), none (-1: its address says Not live
    // yet), turned off (-1)
    const site = () => q(`SELECT live FROM company_app WHERE company_id = 'r1' AND name = 'site'`).map((r) => r.live);
    st.sql.exec("UPDATE app SET production_version = NULL, preview_version = 'p1' WHERE name = 'site'");
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 3);
    assert.deepEqual(site(), [0]);
    st.sql.exec("DELETE FROM app WHERE name = 'site'");
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 4);
    assert.deepEqual(site(), [-1], "no website: a row that says so");
    assert.deepEqual(apps(), ["beta", "pipeline", "site", "www"]);
    app("site", true, true);
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 4, "turned off is none too: unchanged");
    st.sql.exec("DELETE FROM app WHERE name = 'site'");
    app("site", true);
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.equal(batches, 5);
    assert.deepEqual(site(), [1]);
    // A fresh instance reads what was written last: no write
    const fresh = makeDO(st);
    await doReq(fresh.d, "/nothing-here", "GET");
    while (fresh.waits.length) await Promise.all(fresh.waits.splice(0));
    assert.equal(batches, 5);
    // One written before the website was indexed: written once more
    const old = (st.kv.get("repoIndex") as string).replace(/\n\nsite:.*$/, "").replace("apps4:", "apps3:");
    await st.put({ repoIndex: old });
    const older = makeDO(st);
    await doReq(older.d, "/nothing-here", "GET");
    while (older.waits.length) await Promise.all(older.waits.splice(0));
    assert.equal(batches, 6, "an index from before the website's row: written again");
    // Its number of documents, for /dashboard's files icon: kept by triggers, written when it changes
    const docs = () => q(`SELECT n FROM company_documents WHERE company_id = 'r1'`).map((r) => r.n);
    const n = Number(sqlRows(st, "SELECT COUNT(*) AS n FROM document")[0].n);
    assert.deepEqual(docs(), [n]);
    st.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('dx', 'notes/a.md', 'a', ?)", now);
    st.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('dy', 'notes/b.md', 'b', ?)", now);
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.deepEqual(docs(), [n + 2]);
    assert.equal(batches, 7);
    st.sql.exec("DELETE FROM document WHERE id = 'dx'");
    await doReq(d, "/nothing-here", "GET");
    await settle();
    assert.deepEqual(docs(), [n + 1]);
    // The company's own skills (skill-index.ts): written when a document under skills/ or the slug changed, only then
    if (!q(`SELECT 1 FROM sqlite_master WHERE name = 'company_skill'`).length) main.exec(readFileSync(join(ROOT, "migrations/0186_company_skills.sql"), "utf8"));
    const skills = () => q(`SELECT files FROM company_skill WHERE company_id = 'r1' ORDER BY name`).map((r) => JSON.parse(r.files)[0].as);
    const visit = async (o: ReturnType<typeof makeDO>) => {
      await doReq(o.d, "/nothing-here", "GET");
      while (o.waits.length) await Promise.all(o.waits.splice(0));
    };
    st.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('sk', 'skills/tone/SKILL.md', ?, ?)", "---\ndescription: How we write.\n---\n", now);
    const o = makeDO(st);
    await visit(o);
    const slug = st.kv.get("companySlug") as string;
    assert.deepEqual(skills(), [`${slug}-tone`]);
    const was = batches;
    await visit(o);
    await visit(makeDO(st));
    assert.equal(batches, was, "unchanged: not written again");
    // Indexed before the slug was in the gate (until 30 Dec 2026): again, with the same documents
    await st.put({ skillGate: "sk:1" });
    main.exec(`UPDATE company_skill SET files = '[]' WHERE company_id = 'r1'`);
    await visit(makeDO(st));
    assert.deepEqual(skills(), [`${slug}-tone`]);
    // Another slug: under that name
    await st.put({ companySlug: "renamed" });
    await visit(o);
    assert.deepEqual(skills(), ["renamed-tone"]);
    await st.put({ companySlug: slug });
  } finally {
    (DB as any).batch = batch;
  }
  // (the trash and the apps are not under test here)
  d.trash = async () => ({ purgeAll: async () => {} });
  d._apps.destroyAll = () => {};
  await doReq(d, "/destroy", "DELETE");
  await settle();
  assert.deepEqual(rows(), [], "a deleted company's repos go from D1");
  assert.deepEqual(apps(), [], "and its apps");
  assert.deepEqual(q(`SELECT name FROM company_skill WHERE company_id = 'r1'`), [], "and its skills");
});

await test("a deleted company with more app objects than one invocation wipes: only their list stays, and the alarm finishes it", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "big", companyName: "Big", companySlug: "big-1", userEmail: "founder@example.com" });
  for (let i = 0; i < 3; i++) st.sql.exec("INSERT INTO app_object_sweep (op, app, app_key, env, cls, name, incarnation) VALUES ('wipe', 'a', 'a', 'production', 'Room', ?, 'x')", "o" + i);
  d.trash = async () => ({ purgeAll: async () => {} });
  d._apps.destroyAll = () => {};
  const left = () => Number(sqlRows(st, "SELECT COUNT(*) AS n FROM app_object_sweep")[0].n);
  d._apps.sweepPending = () => left() > 0;
  d._apps.sweepObjects = async () => void st.sql.exec("DELETE FROM app_object_sweep WHERE id = (SELECT MIN(id) FROM app_object_sweep)");
  await doReq(d, "/destroy", "DELETE");
  assert.equal(left(), 2, "the list is kept");
  assert.deepEqual(sqlRows(st, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").map((r) => r.name), ["app_object_sweep"], "everything else goes");
  assert.deepEqual([...st.kv.keys()].sort(), ["companyId", "destroyed"]);
  assert.ok(await st.getAlarm(), "the alarm goes on with it");
  // Asked to delete it again (a later step of the deletion failed): fine
  assert.equal((await doReq(d, "/destroy", "DELETE")).status, 200);
  // The alarm in a new instance (a deploy): the company's tables don't come
  // back, so what its objects still report is dropped, not billed
  const { d: d2 } = makeDO(st);
  d2._apps.sweepPending = d._apps.sweepPending;
  d2._apps.sweepObjects = d._apps.sweepObjects;
  await d2.alarm();
  assert.equal(left(), 1);
  const tables = () => sqlRows(st, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
  assert.deepEqual(tables(), ["app_object_sweep"]);
  assert.deepEqual(await d2.appEdgeReport({ requests: 1, logs: [], errors: [], hits: [], usage: [{ app: "a", env: "production", m: { do_requests: 5 } }] }), { overLimit: false });
  await d2.alarm();
  assert.equal(st.kv.size, 0, "done: nothing is left");
  assert.deepEqual(tables(), []);
  assert.equal(await st.getAlarm(), null, "no alarm that would make the tables again");
});

await test("a deletion that stops halfway (a deploy while the tables go): the alarm finishes it, the company doesn't come back", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "half", companyName: "Half", companySlug: "half-1", userEmail: "founder@example.com" });
  st.sql.exec("INSERT INTO app_object_sweep (op, app, app_key, env, cls, name, incarnation) VALUES ('wipe', 'a', 'a', 'production', 'Room', ?, 'x')", "o1");
  d.trash = async () => ({ purgeAll: async () => {} });
  d._apps.destroyAll = () => {};
  const left = () => Number(sqlRows(st, "SELECT COUNT(*) AS n FROM app_object_sweep")[0].n);
  d._apps.sweepPending = () => left() > 0;
  const list = st.list;
  (st as any).list = async () => {
    throw new Error("reset");
  };
  await assert.rejects(doReq(d, "/destroy", "DELETE"), /reset/);
  st.list = list;
  const { d: d2 } = makeDO(st);
  d2._apps.sweepPending = d._apps.sweepPending;
  d2._apps.sweepObjects = async () => void st.sql.exec("DELETE FROM app_object_sweep");
  await d2.alarm();
  assert.equal(st.kv.size, 0);
  assert.equal(await st.getAlarm(), null);
});

await test("the company DO's /init: no setup tasks and no routines; a restart adds none", async () => {
  const st = doStorage();
  const res = await doReq(makeDO(st).d, "/init", "POST", { method: "describe", companyId: "n1", companyName: "New", companySlug: "new-n1", userEmail: "founder@example.com" });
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

await test("the MCP instructions don't point the founder at the company chat (there is none)", () => {
  const mcpSrc = readFileSync(join(ROOT, "src/mcp/mcp.ts"), "utf8");
  assert.ok(!/shows as a line in the company|company chat, so the founder/.test(mcpSrc));
  assert.match(mcpSrc, /recorded, with who made it, in the company's activity \(team activity\), which the founder doesn't read on their own: tell the founder yourself what you changed/);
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
 *  callback with a code; Google's token endpoint answers an id token (with
 *  picture, when given). The user's id. */
async function googleSignUp(toGoogle: Response, cookie: string, email: string, site = "", picture?: string): Promise<string> {
  // A page's redirect to the sign-in page: on with its Google button (the
  // cookies so far go along)
  if (new URL(toGoogle.headers.get("location") || "", ORIGIN).pathname === "/sign-in") {
    cookie = jar(cookie, toGoogle);
    toGoogle = await viaGoogle(toGoogle, cookie);
  }
  const loc = new URL(toGoogle.headers.get("location") || "");
  assert.equal(loc.hostname, "accounts.google.com", "on to Google");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (String(u).startsWith("https://oauth2.googleapis.com/token")) {
      const now = Math.floor(Date.now() / 1000);
      const idToken = `${b64u({ alg: "RS256", kid: "k" })}.${b64u({ iss: "https://accounts.google.com", aud: "google-client", sub: "g-" + email, email, email_verified: true, name: email, ...(picture ? { picture } : {}), iat: now, exp: now + 3600 })}.sig`;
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

await test("Google sign-in: the account's picture on the user (only Google's picture hosts), again on each sign-in; none: the menu shows the initial", async () => {
  const pic1 = "https://lh3.googleusercontent.com/a/fake-one=s96-c";
  const id = await googleSignUp(await call("/dashboard"), "", "pic@example.com", "", pic1);
  assert.equal(q(`SELECT image FROM "user" WHERE id = ?`, id)[0].image, pic1, "on sign-up");
  const pic2 = "https://lh3.googleusercontent.com/a/fake-two=s96-c";
  assert.equal(await googleSignUp(await call("/dashboard"), "", "pic@example.com", "", pic2), id);
  assert.equal(q(`SELECT image FROM "user" WHERE id = ?`, id)[0].image, pic2, "updated on the next sign-in");
  // Not Google's picture host: not stored (and the old one goes)
  await googleSignUp(await call("/dashboard"), "", "pic@example.com", "", "https://evil.example/x.png");
  assert.equal(q(`SELECT image FROM "user" WHERE id = ?`, id)[0].image, null);
  const other = await googleSignUp(await call("/dashboard"), "", "pic2@example.com", "", "https://lh3.googleusercontent.com.evil.example/a");
  assert.equal(q(`SELECT image FROM "user" WHERE id = ?`, other)[0].image, null, "a look-alike host: none on sign-up");
  // The menu: the picture (no referrer, lazy, sized), else the initial
  main.prepare(`UPDATE "user" SET image = ? WHERE id = ?`).run(pic1, id);
  const { html } = await page("/dashboard", await sessionCookie(id));
  assert.ok(menuOf(html).includes(`<img class="av" src="${pic1}" alt="pic@example.com" title="pic@example.com &lt;pic@example.com&gt;" width="22" height="22" referrerpolicy="no-referrer" loading="lazy">`), menuOf(html));
  const plain = await page("/account", await sessionCookie(other));
  assert.ok(menuOf(plain.html).includes('<span class="av" title="pic2@example.com &lt;pic2@example.com&gt;" role="img" aria-label="pic2@example.com">p</span>'));
  // Nobody sets their own picture or name (Better Auth's /update-user is off)
  const set = await call("/api/auth/update-user", {
    method: "POST",
    headers: { cookie: await sessionCookie(other), "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ image: "https://sites.googleusercontent.com/beacon.png", name: "Someone" })
  });
  assert.equal(set.status, 404);
  assert.equal(q(`SELECT image FROM "user" WHERE id = ?`, other)[0].image, null);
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

// ---------- Firmkit: the second brand on firmkit.ai (brand.ts) ----------

const FK = "https://firmkit.ai";

await test("Firmkit: firmkit.ai serves the landing page in Firmkit (the same logo); openpolsia.com's byte for byte as before", async () => {
  for (const path of ["/", "/mcp"]) {
    const res = await call(FK + path, { headers: { accept: "text/html" } });
    assert.equal(res.status, 200, path);
    const html = await res.text();
    // brandText's page, but for its addresses for search engines: on openpolsia.com (site-seo.ts)
    const seoBack = (h: string) => h.replace(/(<link rel="(?:canonical|alternate)"[^>]*href="|<meta property="og:url" content=")https:\/\/firmkit\.ai/g, "$1https://openpolsia.com");
    assert.equal(html, seoBack(brandText(firmkitHtml, BRANDS.firmkit)), path);
    assert.doesNotMatch(withoutSeoTags(html), /Open ?Polsia|Open%20Polsia|openpolsia\.com/, path);
    assert.match(html, /<title>[^<]*Firmkit[^<]*<\/title>/);
    assert.ok(html.includes('<link rel="canonical" href="https://openpolsia.com/" />'));
    assert.ok(html.includes('href="https://github.com/janwilmake/openpolsia"'), "Source: the same repo");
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

await test("Firmkit: the signed-in pages on firmkit.ai say Firmkit (menu, Add to Claude, the MCP address); the founder's data as it is; sign-in there comes back there", async () => {
  // A company named after OpenPolsia: its name as it is, in the brand's own text only
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c9', 'u1', 'OpenPolsia Fans', 'opfans', 'describe', ?)`).run(now);
  const { status, html } = await page(FK + "/dashboard");
  main.prepare(`DELETE FROM "company" WHERE id = 'c9'`).run();
  assert.equal(status, 200);
  assert.ok(menuOf(html).includes("<span>Firmkit</span>"));
  assert.match(html, /<title>Companies — Firmkit<\/title>/);
  assert.ok(html.includes("connectorName=Firmkit&amp;connectorUrl=https%3A%2F%2Ffirmkit.ai%2Fmcp"));
  assert.ok(html.includes(">OpenPolsia Fans</a>") && html.includes('<a href="https://opfans.openpolsia.app" target="_blank" rel="noopener">site</a>'), "the company's name and its brand's address as they are");
  for (const path of ["/account", "/dashboard/acme"]) {
    const p = await page(FK + path);
    assert.equal(p.status, 200, path);
    assert.doesNotMatch(p.html.replace(/acme(@|\.)openpolsia\.app/g, ""), /Open ?Polsia|openpolsia\.com/, path);
  }
  grant("g9", "u1", "OpenPolsia bot (openpolsia.app)");
  const agents = (await page(FK + "/account")).html;
  main.prepare(`DELETE FROM mcp_grant WHERE id = 'g9'`).run();
  assert.ok(agents.includes('<span class="name">OpenPolsia bot (openpolsia.app)</span>'), "the agent's name unchanged");
  assert.ok(agents.includes('value="https://firmkit.ai/mcp"') && agents.includes("<span>Firmkit</span>"));
  const out = await call(FK + "/dashboard?x=1");
  assert.equal(out.status, 302);
  assert.equal(new URL(out.headers.get("location")!).origin, FK, "firmkit.ai's own sign-in page");
  const google = new URL((await viaGoogle(out)).headers.get("location")!);
  assert.equal(google.searchParams.get("redirect_uri"), FK + "/api/auth/callback/google");
});

await test("Firmkit: a founder who signs up on firmkit.ai (Google sign-in there, back there) is a Firmkit user (user.brand) with the sign-up source; on openpolsia.com an OpenPolsia one", async () => {
  for (const [site, email, brand] of [[FK, "kit@example.com", "firmkit"], [ORIGIN, "op@example.com", "openpolsia"]]) {
    const cookie = jar("", await call(site + "/"));
    const toGoogle = await viaGoogle(await call(site + "/dashboard", { headers: { cookie } }), cookie);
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
