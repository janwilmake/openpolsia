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
// - The company AI is off (company-ai.ts): the chat and running a task
//   again answer 410 through the owner API, and the DO's chat, admin chat,
//   support tasks, founder email and task retry answer 410 too; POST
//   /api/companies makes a company without setup tasks or routines; the
//   alarm runs the app crons that are due but no task, routine or setup
//   task (no AI slot taken), and its next alarm is the next cron, not a
//   task; ensureInit adds no default routines and drops a queued founder
//   email (it stays in the inbox); a founder's email is stored but starts
//   no chat turn; the owner gets no AI health alert. With the switch on
//   (the AI's own checks) the alarm runs tasks again: one switch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { CompanyDO } from "../src/company-do";
import { COMPANY_AI_ENABLED, MOVED_TO_CLAUDE, companyAiEnabled, setCompanyAiForTests } from "../src/company-ai";
import { ADD_TO_CLAUDE_URL, movedNotice, movedPageHTML } from "../src/pages/moved";
import { handleInboundMail, type InboundMail } from "../src/inbound-mail";
import { checkHealth } from "../src/monitor";
import { createCard } from "../src/cards";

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
  "0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0026_mail_domain", "0044_routine_triggers"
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
const mcpHtml = readFileSync(join(ROOT, "public/mcp.html"), "utf8");

// ---------- The dashboard: one screen ----------

await test("the switch is off: COMPANY_AI_ENABLED is false, and nothing turned it on", () => {
  assert.equal(COMPANY_AI_ENABLED, false);
  assert.equal(companyAiEnabled(), false);
});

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
  assert.match(html, /Then open the Code tab in the Claude app\./);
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
  // The return address of both (worker.ts and the billing tool, mcp-account.ts)
  const workerSrc = readFileSync(join(ROOT, "src/worker.ts"), "utf8");
  const accountSrc = readFileSync(join(ROOT, "src/mcp-account.ts"), "utf8");
  const stripeSrc = readFileSync(join(ROOT, "src/stripe.ts"), "utf8");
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

await test("the public pages: no start or chat on the dashboard, no AI credits; pricing keeps the fee brackets and the subscription", async () => {
  for (const name of ["", "pricing", "terms", "privacy"]) {
    const html = await (await call("/" + name)).text();
    assert.ok(html.length > 500, name);
    assert.ok(!/href="\/new"/.test(html), `${name}: no link to the old start page`);
    assert.ok(!/href="\/about"/.test(html), `${name}: no link to the About page`);
  }
  const pricing = await (await call("/pricing")).text();
  assert.ok(!/credit/i.test(pricing), "no AI credits");
  assert.ok(!/AI employee|chat with/i.test(pricing), "no company AI");
  assert.ok(!pricing.includes('href="/dashboard">Start'), "no trial button on the dashboard");
  assert.match(pricing, /\$50 <small>per company \/ month<\/small>/);
  assert.match(pricing, /3-day free trial/);
  assert.match(pricing, /20% of the first €100, 10% up to €1,000, 7\.5% up to €10,000 and 5% above/);
  assert.match(pricing, /up to \$1 a month/);
  assert.match(pricing, /up to \$20 a month/);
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

// ---------- The company AI is off: the owner API ----------

await test("the owner API: the chat (every /chat path) and running a task again answer 410, before the company DO; the rest still reaches it", async () => {
  for (const [method, path] of [
    ["POST", "/api/company/c1/chat/stream"],
    ["POST", "/api/company/c1/chat"],
    ["GET", "/api/company/c1/chat"],
    ["GET", "/api/company/c1/chat/streaming"],
    ["POST", "/api/company/c1/tasks/t1/retry"]
  ]) {
    const before = doFetches.length;
    const res = await call(path, { method, headers: { ...sameSite, "content-type": "application/json" }, body: method === "POST" ? JSON.stringify({ content: "hi" }) : undefined });
    assert.equal(res.status, 410, `${method} ${path}`);
    assert.equal(((await res.json()) as any).error, MOVED_TO_CLAUDE);
    assert.equal(doFetches.length, before, "the DO isn't asked");
  }
  // Not the founder's company: 404 as before (nothing said about it)
  assert.equal((await call("/api/company/c2/chat/stream", { method: "POST", headers: sameSite, body: "{}" })).status, 404);
  // Documents and the rest: through to the DO as before
  const before = doFetches.length;
  assert.equal((await call("/api/company/c1/documents", { headers: { cookie: founder } })).status, 200);
  assert.deepEqual(doFetches.slice(before), [["c1", "/documents"]]);
});

await test("POST /api/companies: a company, and the DO's /init (which makes no tasks now)", async () => {
  const before = doFetches.length;
  const res = await call("/api/companies", { method: "POST", headers: { ...sameSite, "content-type": "application/json" }, body: JSON.stringify({ method: "describe", sourceInput: "Socks" }) });
  assert.equal(res.status, 200);
  const { id } = (await res.json()) as any;
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = ?`, id)[0].user_id, "u1");
  assert.deepEqual(doFetches.slice(before), [[id, "/init"]]);
});

// ---------- The company AI is off: the company DO ----------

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
  const runs = { crons: 0, tasks: 0, drains: 0 };
  d._apps = {
    nextCronAt: () => nextCron,
    runDueCrons: async () => {
      runs.crons++;
      return "ok";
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
    stripe: {}
  };
  // What would run the AI, counted (the real ones call the model)
  const taskAlarm = d.taskAlarm.bind(d);
  d.taskAlarm = async () => {
    runs.tasks++;
    return taskAlarm();
  };
  d.drainFounderEmails = async () => void runs.drains++;
  return { d, runs, waits };
}
const sqlRows = (st: ReturnType<typeof doStorage>, qs: string, ...a: any[]) => [...st.sql.exec(qs, ...a)] as any[];
const doReq = (d: any, path: string, method = "POST", body: unknown = {}) =>
  d.fetch(new Request("https://do" + path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) }));

await test("the company DO: the chat, admin chat turns, support tasks, founder emails and task retries answer 410; nothing is stored", async () => {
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
    assert.equal(res.status, 410, path);
    assert.equal(((await res.json()) as any).error, MOVED_TO_CLAUDE, path);
  }
  assert.equal(sqlRows(st, "SELECT COUNT(*) AS n FROM chat_message")[0].n, rowsBefore, "no chat rows");
  assert.deepEqual(sqlRows(st, "SELECT id FROM task"), [], "no task");
  assert.equal(st.kv.get("founderEmailQueue"), undefined, "no queued email");
  // Reading stays (the admin API's read of the chat)
  assert.equal((await doReq(d, "/chat", "GET")).status, 200);
});

await test("the company DO's /init: no setup tasks and no routines, from the dashboard's path too; a restart adds none", async () => {
  const st = doStorage();
  const res = await doReq(makeDO(st).d, "/init", "POST", { method: "surprise", companyId: "n1", companyName: "New", companySlug: "new-n1", userEmail: "founder@example.com" });
  assert.deepEqual(await res.json(), { ok: true, tasks_created: 0 });
  assert.deepEqual(sqlRows(st, "SELECT title FROM task"), []);
  assert.equal(st.kv.get("companySlug"), "new-n1");
  await doReq(makeDO(st).d, "/stats", "GET");
  assert.deepEqual(sqlRows(st, "SELECT title FROM task"), [], "none after a restart");
});

/** An existing company from before the move: a setup task, a due
 *  routine, a founder's own weekly task, a queued founder email, and
 *  storage without the routine flags (ensureInit would add them). */
async function oldCompany() {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/stats", "GET"); // ensureInit: the tables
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
  assert.equal(runs.tasks, 0, "no task part");
  assert.equal(runs.drains, 0, "no founder email turn");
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
  await doReq(makeDO(st, null).d, "/stats", "GET");
  assert.deepEqual(st.alarms, [], "no alarm at all without crons");
});

await test("a card the founder decides on an open dashboard (founderCard): no follow-up task for the company AI; the follow-up comes back in the answer", async () => {
  const st = doStorage();
  const { d } = makeDO(st);
  await doReq(d, "/init", "POST", { method: "describe", companyId: "c1", companyName: "Acme", companySlug: "acme" });
  const made = createCard(st.sql, "acme", { kind: "decision", title: "Which price?", body: "$10 or $20" }) as any;
  const id = made.card?.id ?? made.id;
  assert.ok(id, JSON.stringify(made));
  const res = await d.fetch(
    new Request(`https://do/cards/${id}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-company-id": "c1", "x-company-slug": "acme", "x-company-name": "Acme" },
      body: JSON.stringify({ action: "approve", answer: "$20" })
    })
  );
  const out = (await res.json()) as any;
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.card.status, "approved");
  assert.deepEqual(sqlRows(st, "SELECT id FROM task"), [], "no task");
  assert.equal(out.followUp?.answer, "$20", "the follow-up is in the answer");
});

await test("upkeep: a company with apps but no crons or trash still gets its alarm within a day (usage to D1, retired databases); one without apps none", async () => {
  const DAY = 24 * 3600_000;
  // A restart (ensureInit) of a company with an app
  const st = doStorage();
  const t0 = Date.now();
  await doReq(makeDO(st, null, true).d, "/stats", "GET");
  const at = await st.getAlarm();
  assert.ok(at !== null && at >= t0 + DAY - 5000 && at <= Date.now() + DAY, "about a day away: " + at);
  // The alarm: upkeep runs (logs, retired databases, usage), and it comes back in a day
  const { d, runs, waits } = makeDO(st, null, true);
  let swept = 0;
  let mirrored = 0;
  d._apps.sweepRetiredFacets = () => void swept++;
  d._apps.mirrorUsageNow = async () => void mirrored++;
  st.clearAlarm();
  await d.alarm();
  await Promise.all(waits);
  assert.equal(swept, 1);
  assert.equal(mirrored, 1);
  assert.equal(runs.tasks, 0);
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
  await doReq(e, "/stats", "GET");
  st.clearAlarm();
  await e.ensureAlarm();
  const ea = await st.getAlarm();
  assert.ok(ea !== null && ea <= Date.now() + DAY);
  // No apps: no alarm
  const none = doStorage();
  await doReq(makeDO(none, null, false).d, "/stats", "GET");
  assert.equal(await none.getAlarm(), null);
});

await test("ensureInit after the move: no default routines added, the queued founder email dropped (it is in the inbox)", async () => {
  const st = await oldCompany();
  const { d, runs } = makeDO(st);
  await doReq(d, "/stats", "GET");
  assert.deepEqual(sqlRows(st, "SELECT routine FROM task WHERE routine IS NOT NULL").map((r) => r.routine), ["weekly_update"], "only the one it had");
  assert.equal(st.kv.get("weeklyRoutineAdded"), undefined);
  assert.equal(st.kv.get("growthRoutineAdded"), undefined);
  assert.equal(st.kv.get("founderEmailQueue"), undefined);
  assert.equal(runs.drains, 0);
});

await test("one switch: with the company AI on (its own checks), the alarm runs tasks again and /init makes setup tasks", async () => {
  setCompanyAiForTests(true);
  try {
    const st = await oldCompany();
    const { d, runs, waits } = makeDO(st, null);
    d.taskAlarm = async () => void runs.tasks++;
    await d.alarm();
    await Promise.all(waits);
    assert.equal(runs.tasks, 1);
    const st2 = doStorage();
    const made = (await (await doReq(makeDO(st2).d, "/init", "POST", { method: "describe", sourceInput: "Socks", companyId: "n2", companyName: "Socks", companySlug: "socks" })).json()) as any;
    assert.ok(made.tasks_created >= 4);
  } finally {
    setCompanyAiForTests(null);
  }
  assert.equal(companyAiEnabled(), false);
});

// ---------- Inbound email and the owner's alerts ----------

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
  // The same email with the AI on starts a turn
  setCompanyAiForTests(true);
  try {
    calls.length = 0;
    await handleInboundMail(mailEnv, { id: "c1", slug: "acme", user_id: "u1" }, mail);
    assert.deepEqual(calls, ["/emails", "/inbound/founder-email"]);
  } finally {
    setCompanyAiForTests(null);
  }
  // (The founder_email routine still fires with the AI off: mail-domain-test.ts)
});

await test("the MCP instructions and sendMessage don't point the founder at the company chat (it answers 410)", () => {
  const mcpSrc = readFileSync(join(ROOT, "src/mcp.ts"), "utf8");
  assert.ok(!/shows as a line in the company|company chat, so the founder/.test(mcpSrc));
  assert.match(mcpSrc, /recorded in OpenPolsia's call log, which the founder doesn't read: tell the founder yourself what you changed/);
  const op = readFileSync(join(ROOT, "src/llm-operator.ts"), "utf8");
  assert.match(op, /description: "Keep a note in the company's internal log \(for OpenPolsia support; the founder doesn't see it\)/);
});

await test("the owner's AI health alert is off (no query, no email); the daily report has no AI warning", async () => {
  let asked = 0;
  await checkHealth({ DB: { prepare: () => (asked++, DB.prepare("SELECT 1")) } } as any);
  assert.equal(asked, 0);
  const src = readFileSync(join(ROOT, "src/monitor.ts"), "utf8");
  assert.match(src, /const failing = companyAiEnabled\(\) && /);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
