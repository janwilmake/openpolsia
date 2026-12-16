// Checks for the admin API (no Cloudflare): node scripts/check.mjs admin
// - admin auth on its endpoints, and the admin-guard rules (Origin, bearer,
//   JSON) for its writes
// - app logs through the admin API
// - eval companies: made for the eval users, deletable only when they are
//   eval companies, and left out of the customers' metrics and daily report
// - sign-ups by source (signup-source.ts): the groups (polsia-related, MCP
//   client, referrer host, direct, unknown), per day, the admin endpoint
// - the funnel per source (source-funnel.ts): source (ref, client), brand,
//   each stage, week 2's eligibility, per week, the endpoint, the metrics
//   section and the daily report's (counts only), the company DO's facts
// - weekly active founders (retention.ts): doing vs read tools, the weeks
//   from the call log and the rollup, WAF, cohorts, this week's founders
//   (masked), paid companies, the rollup and its endpoints, the daily report
// - founders by country (founder-country.ts): first seen wins, sign-ups,
//   WAF and paid companies per country, the section and the endpoint
// - the eval scenario format of the skill evals: every scenario in
//   scripts/evals parses, bad ones are refused with reasons, the checks,
//   and the .xlsx fixture
// Runs with Node's SQLite standing in for D1.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { handleAdmin } from "../src/platform/admin";
import { planMoveStripe, planMoveOf, monthlyOf, type PlanSubscription } from "../src/capabilities/payments/plan-move";
import { adminWriteRefusal } from "../src/platform/admin-guard";
import { windowStats } from "../src/platform/monitor";
import { EVAL_USER_IDS, notEvalCompany } from "../src/platform/evals";
import { grantForAccessToken } from "../src/mcp/mcp-oauth";
import { NONE, campaignReport, recordSignupSource, signupSources, sourceGroup } from "../src/platform/signup-source";
import { campaignSection, countrySection, retentionSection, signupSourcesSection, sourceFunnelSection } from "../src/platform/pages/admin-metrics";
import { countryOf, countryReport, recordCountry } from "../src/platform/founder-country";
import { isDoingTool, maskEmail, retentionReport, rollupFounderActivity } from "../src/platform/retention";
import { funnelEmailHTML, wafEmailHTML } from "../src/platform/monitor";
import { applyHits, ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { companyFunnelFacts, sourceFunnel, sourceOf, weekOf } from "../src/platform/source-funnel";
// @ts-ignore plain JS module
import { parseScenario, evaluateChecks, combineRuns, buildXlsx, skillPreface } from "./evals/scenario.mjs";

/** The repo (the check script sets it: this file runs bundled elsewhere) */
const ROOT = process.env.OP_ROOT || process.cwd();

let failures = 0;
function ok(cond: unknown, msg: string, detail?: unknown) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log("       " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 800));
  }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The Durable Object's sql.exec on Node's SQLite. */
function shim(db: DatabaseSync) {
  return {
    exec(q: string, ...args: any[]) {
      const select = /^\s*(SELECT|WITH|PRAGMA)/i.test(q) || /\bRETURNING\b/i.test(q);
      if (!select && !args.length) {
        db.exec(q);
        return Object.assign([], { toArray: () => [], one: () => undefined });
      }
      const st = db.prepare(q);
      const rows = select ? (st.all(...args) as any[]).map((r) => ({ ...r })) : (st.run(...args), []);
      return Object.assign(rows, { toArray: () => rows, one: () => rows[0] });
    }
  };
}

/** D1 on Node's SQLite (prepare/bind/first/all/run/batch). */
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (db.prepare(q).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(q).all(...args) }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
    _run: () => db.prepare(q).run(...args)
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => list.map((s) => ({ meta: { changes: Number(s._run().changes) } }))
  } as unknown as D1Database;
}

/** The D1 tables these checks touch. */
function mainDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, task_credits INTEGER DEFAULT 50, tasks_used INTEGER DEFAULT 0, subscription_status TEXT DEFAULT 'none', stripe_subscription_id TEXT, subscribed_company_count INTEGER DEFAULT 0);
    CREATE TABLE usage_event (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, company_id TEXT, kind TEXT NOT NULL, model TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, quantity INTEGER NOT NULL DEFAULT 1, estimated INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE revenue_event (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, user_id TEXT, stripe_customer_id TEXT, amount_usd REAL NOT NULL, kind TEXT NOT NULL, billing_reason TEXT);
    CREATE TABLE task_event (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, title TEXT, setup INTEGER, status TEXT, model TEXT, created_at TEXT);
    CREATE TABLE admin_device (device_code TEXT PRIMARY KEY, user_code TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', client TEXT, token TEXT, token_expires_at TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE admin_token (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, company_id TEXT);
  `);
  db.exec(readFileSync(join(ROOT, "migrations/0025_admin_runs.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0085_company_audit.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0046_signup_source.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0138_start_device_ref.sql"), "utf8"));
  // The funnel per source: grants, the call log, brands, live charges
  for (const m of ["0028_stripe_revenue", "0038_mcp", "0042_mcp_sessions", "0047_brand", "0050_mcp_grant_ref"]) {
    db.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  }
  return db;
}

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function main() {
  const main = mainDb();
  const DB = d1(main);
  main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u1', 'Founder', 'founder@example.com', '2026-11-01', '2026-11-01')`).run();
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES ('co1', 'u1', 'Acme Kites', 'acme', '2026-11-01')`).run();

  // ---------- The admin API ----------
  console.log("admin API");
  const TOKEN = "opa_testtoken_123";
  main.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tk1', ?, 'admin1', '2026-11-01', '2999-01-01')`).run(await sha256hex(TOKEN));
  main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('admin1', 'Admin', 'admin@example.com', '2026-11-01', '2026-11-01')`).run();
  const doCalls: { path: string; body: any }[] = [];
  let evalInitFails = false;
  /** Company DOs' funnel facts (source-funnel.ts); "boom": the call fails */
  const FACTS: Record<string, { live: boolean; signup: boolean } | "boom"> = {};
  const env: any = {
    DB,
    ADMIN_EMAILS: "admin@example.com",
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "s",
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        // The dry run of judging old app versions (app-trust.ts)
        appTrustDryRun: async () => (id === "co1" ? [{ app: "shop", version: "v1", where: "live", status: "member", created_at: "2026-12-08T10:00:00Z", withheld: ["KEY", "the live Stripe key"] }] : []),
        funnelFacts: async () => {
          const f = FACTS[id];
          if (f === "boom") throw new Error("DO unreachable");
          return f ?? { live: false, signup: false };
        },
        fetch: async (req: Request) => {
          const u = new URL(req.url);
          const body = req.method === "GET" ? null : await req.json().catch(() => null);
          doCalls.push({ path: u.pathname, body });
          if (u.pathname === "/admin/eval-init" && evalInitFails) return new Response("boom", { status: 500 });
          if (u.pathname === "/app-logs") return Response.json({ app: u.searchParams.get("app"), env: u.searchParams.get("env"), limit: u.searchParams.get("limit"), lines: [] });
          return Response.json({ ok: true });
        }
      })
    }
  };
  const auth: any = { api: { getSession: async () => null } };
  const call = async (method: string, path: string, opts: { token?: string | null; origin?: string; body?: unknown; type?: string } = {}) => {
    const url = new URL("https://openpolsia.com" + path);
    const headers: Record<string, string> = {};
    if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? TOKEN}`;
    if (opts.origin) headers.origin = opts.origin;
    if (method !== "GET") headers["content-type"] = opts.type ?? "application/json";
    const req = new Request(url, { method, headers, body: method === "GET" ? undefined : JSON.stringify(opts.body ?? {}) });
    const res = (await handleAdmin(req, env, auth, url))!;
    return { status: res.status, data: (await res.json().catch(() => null)) as any };
  };
  const NEW_ENDPOINTS: [string, string][] = [
    ["GET", "/admin/api/app-trust/dry-run"],
    ["POST", "/admin/api/company/co1/usage/budget"],
    ["POST", "/admin/api/eval/company"],
    ["GET", "/admin/api/eval/companies"],
    ["DELETE", "/admin/api/eval/company/co1"],
    ["POST", "/admin/api/eval/company/co1/mcp-token"],
    ["GET", "/admin/api/company/co1/apps/site/logs"],
    ["POST", "/admin/api/company/co1/stripe/fee-rate"]
  ];
  for (const [m, p] of NEW_ENDPOINTS) {
    const noAuth = await call(m, p, { token: null });
    ok(noAuth.status === (m === "GET" ? 401 : 403), `${m} ${p}: refused without a token (${noAuth.status})`);
    const wrong = await call(m, p, { token: "opa_wrongtoken" });
    ok(wrong.status === 401, `${m} ${p}: refused with an unknown token (${wrong.status})`);
    if (m !== "GET") {
      const cross = await call(m, p, { origin: "https://evil.openpolsia.com" });
      ok(cross.status === 403, `${m} ${p}: refused from another origin`);
      const form = await call(m, p, { type: "text/plain" });
      ok(form.status === 415, `${m} ${p}: refused without a JSON body`);
    }
  }
  // The dry run of judging old app versions: per company, read-only, paged
  {
    const dry = await call("GET", "/admin/api/app-trust/dry-run?limit=10");
    ok(dry.status === 200 && dry.data.judging === "off" && dry.data.scanned === 1 && dry.data.next === null, "app-trust dry run: a page of companies, judging off", dry.data);
    ok(JSON.stringify(dry.data.companies) === JSON.stringify([{ id: "co1", slug: "acme", owner: "founder@example.com", versions: [{ app: "shop", version: "v1", where: "live", status: "member", created_at: "2026-12-08T10:00:00Z", withheld: ["KEY", "the live Stripe key"] }] }]), "app-trust dry run: which live versions would lose what", dry.data);
    const page2 = await call("GET", "/admin/api/app-trust/dry-run?after=co1");
    ok(page2.status === 200 && page2.data.scanned === 0 && page2.data.companies.length === 0, "app-trust dry run: after the last company, nothing");
  }
  // An admin page opened on firmkit.ai goes to openpolsia.com, where the passkey works
  {
    const page = async (u: string, method = "GET", e: any = env) => {
      const res = (await handleAdmin(new Request(u, { method }), e, auth, new URL(u)))!;
      return { status: res.status, to: res.headers.get("location") };
    };
    const metrics = await page("https://firmkit.ai/admin/metrics?days=7");
    ok(metrics.status === 302 && metrics.to === "https://openpolsia.com/admin/access?next=%2Fadmin%2Fmetrics%3Fdays%3D7", "firmkit.ai/admin/metrics goes to openpolsia.com's access page", metrics);
    const access = await page("https://firmkit.ai/admin/access?code=ABCD-2345");
    ok(access.to === "https://openpolsia.com/admin/access?code=ABCD-2345", "the access page keeps its code", access);
    const odd = await page("https://firmkit.ai/admin//evil.example");
    ok(new URL(odd.to!).origin === "https://openpolsia.com", "an odd path never leaves openpolsia.com", odd);
    ok((await page("https://openpolsia.com/admin/metrics")).status === 404, "openpolsia.com answers itself (no loop)");
    ok((await page("http://localhost:8787/admin/metrics")).status === 404, "the local server answers itself");
    ok((await page("https://firmkit.ai/admin/api/eval/companies")).status === 401, "the admin API isn't redirected");
    ok((await page("https://firmkit.ai/admin/passkey/auth/options", "POST")).status === 403, "a write on firmkit.ai stays refused");
  }
  // The access page as a signed-in admin: the address to go on to can't end its script
  {
    const db2 = new DatabaseSync(":memory:");
    db2.exec(`CREATE TABLE "session" (id TEXT PRIMARY KEY, sign_in TEXT); INSERT INTO "session" VALUES ('s1', 'google');`);
    db2.exec(readFileSync(join(ROOT, "migrations/0011_admin_access.sql"), "utf8"));
    const signedIn: any = { api: { getSession: async () => ({ user: { id: "admin1", email: "admin@example.com" }, session: { id: "s1" } }) } };
    const u = new URL("https://openpolsia.com/admin/access?next=" + encodeURIComponent("/admin</script><script>alert(1)</script>"));
    const res = (await handleAdmin(new Request(u), { ...env, DB: d1(db2) }, signedIn, u))!;
    const html = await res.text();
    ok(res.status === 200 && html.split("</script>").length === 2 && !html.includes("<script>alert"), "the access page: next can't end the page's script");
  }
  // A 30-day token: it ends when its user leaves ADMIN_EMAILS, and logout revokes it
  {
    const T2 = "opa_secondtoken_456";
    main.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tk2', ?, 'admin1', '2026-11-01', '2999-01-01')`).run(await sha256hex(T2));
    const T3 = "opa_notadmin_789";
    main.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tk3', ?, 'u1', '2026-11-01', '2999-01-01')`).run(await sha256hex(T3));
    ok((await call("GET", "/admin/api/eval/companies", { token: T3 })).status === 401, "a token whose user is not in ADMIN_EMAILS is refused");
    ok((await call("GET", "/admin/api/eval/companies", { token: T2 })).status === 200, "a second admin token works");
    const was = env.ADMIN_EMAILS;
    env.ADMIN_EMAILS = "other@example.com";
    ok((await call("GET", "/admin/api/eval/companies", { token: T2 })).status === 401, "a token stops working when its email leaves ADMIN_EMAILS");
    env.ADMIN_EMAILS = was;
    const out = await call("DELETE", "/admin/api/token", { token: T2 });
    ok(out.status === 200 && out.data?.ok === true, "DELETE /admin/api/token logs out", out.data);
    ok((await call("GET", "/admin/api/eval/companies", { token: T2 })).status === 401, "a logged-out token is refused");
    ok((await call("GET", "/admin/api/eval/companies")).status === 200, "logout revokes only its own token");
    // The request opadmin.sh logout sends gets past the write guard; without the JSON type it would not
    const logoutReq = (type?: string) =>
      new Request("https://openpolsia.com/admin/api/token", { method: "DELETE", headers: { authorization: `Bearer ${T2}`, ...(type ? { "content-type": type } : {}) }, body: "{}" });
    ok(adminWriteRefusal(logoutReq("application/json"), new URL("https://openpolsia.com/admin/api/token"), env) === null, "logout as opadmin.sh sends it passes the guard");
    ok(adminWriteRefusal(logoutReq(), new URL("https://openpolsia.com/admin/api/token"), env)?.status === 415, "logout without the JSON type is refused (the script must send it)");
    // Device pickup: the token is derived, never stored, and handed out once
    main.prepare(`INSERT INTO admin_device (device_code, user_code, status, client, token_expires_at, created_at, expires_at) VALUES ('dev1', 'AAAA-BBBB', 'approved', 'x', '2999-01-01', '2026-11-01', '2999-01-01')`).run();
    const pick = await call("POST", "/admin/api/device/token", { token: null, body: { device_code: "dev1" } });
    ok(pick.status === 200 && /^opa_[A-Za-z0-9_-]{40,}$/.test(pick.data?.token), "device pickup hands out an opa_ token", pick.data);
    ok(main.prepare(`SELECT token, status FROM admin_device WHERE device_code = 'dev1'`).get()?.status === "used", "... marks the login used");
    ok((await call("POST", "/admin/api/device/token", { token: null, body: { device_code: "dev1" } })).status === 400, "... only once");
    const anon = await call("DELETE", "/admin/api/token", { token: null });
    ok(anon.status === 401 || anon.status === 403, `logout needs a token (${anon.status})`);
  }
  ok(adminWriteRefusal(new Request("https://openpolsia.com/admin/api/eval/company", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }), new URL("https://openpolsia.com/admin/api/eval/company"), env) === null, "a bearer JSON write without Origin goes through the guard");
  ok(doCalls.length === 0, "nothing reached a company before auth", doCalls);

  const logs = await call("GET", "/admin/api/company/acme/apps/site/logs?env=preview&limit=500");
  ok(logs.status === 200 && logs.data.app === "site" && logs.data.env === "preview" && logs.data.limit === "200", "app logs: the app's lines (env and limit passed on, limit capped)", logs.data);
  // A platform admin's look at one company: in admin_audit with the company,
  // and in the company's own activity (who, what, never the content)
  {
    const a = main.prepare(`SELECT actor, method, path, company_id FROM admin_audit ORDER BY id DESC LIMIT 1`).get() as any;
    ok(a.company_id === "co1" && a.method === "GET" && a.path.startsWith("/admin/api/company/acme/apps/site/logs") && a.actor === "token:tk1", "admin_audit: who, the company, what, for an app's logs", a);
    const c = main.prepare(`SELECT actor_kind, actor_label, via, action, detail FROM company_audit WHERE company_id = 'co1' ORDER BY id DESC LIMIT 1`).get() as any;
    ok(c?.action === "admin.view" && c.via === "admin" && c.actor_kind === "system" && /admin \(admin@example\.com\)$/.test(c.actor_label) && c.detail === "app site: its logs", "company activity: the admin's look at the app's logs (the fact, not the lines)", c);
    const full = await call("GET", "/admin/api/company/acme?full=1");
    const v = main.prepare(`SELECT action, detail FROM company_audit WHERE company_id = 'co1' ORDER BY id DESC LIMIT 1`).get() as any;
    ok(full.status === 200 && v.action === "admin.view" && /^the company's data in full/.test(v.detail), "company activity: the admin's look at the company's data", v);
    const n = (main.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'co1'`).get() as any).n;
    ok((await call("GET", "/admin/api/company/acme/no-such-part")).status === 404, "an unknown part: 404");
    ok((main.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'co1'`).get() as any).n === n, "... and nothing in the company's activity (it did nothing)");
  }
  // A big-volume deal: the company's own rate (migration 0069), only through this route
  main.exec(readFileSync(join(ROOT, "migrations/0069_fee_flat.sql"), "utf8"));
  const rate = await call("POST", "/admin/api/company/acme/stripe/fee-rate", { body: { bps: 750 } });
  {
    const c = main.prepare(`SELECT action, detail FROM company_audit WHERE company_id = 'co1' ORDER BY id DESC LIMIT 1`).get() as any;
    ok(c.action === "admin.change" && c.detail === "Stripe: its fee rate", "company activity: an admin's change, after it ran, without its body", c);
  }
  ok(rate.status === 200 && rate.data.feeBps === 750 && /^7.5% of each payment/.test(rate.data.fee) && /Platform pricing/.test(rate.data.note), "fee rate: set, and says to set it in Stripe too", rate.data);
  ok((main.prepare(`SELECT fee_bps FROM "company" WHERE id = 'co1'`).get() as any).fee_bps === 750, "fee rate: stored on the company");
  {
    const before = (main.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'co1'`).get() as any).n;
    for (const bad of [1001, 7.5, -1, "750", undefined]) ok((await call("POST", "/admin/api/company/acme/stripe/fee-rate", { body: { bps: bad } })).status === 400, `fee rate: ${String(bad)} refused`);
    ok((main.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'co1'`).get() as any).n === before, "refused changes: nothing in the company's activity");
  }
  const cleared = await call("POST", "/admin/api/company/acme/stripe/fee-rate", { body: { bps: null } });
  ok(cleared.status === 200 && cleared.data.fee === "10% of each payment (at least €0.30), Stripe's fees included" && (main.prepare(`SELECT fee_bps FROM "company" WHERE id = 'co1'`).get() as any).fee_bps === null, "fee rate: null is the standard 10% again", cleared.data);

  // Existing subscribers onto the $20 price with at least 2 companies (plan-move.ts), Stripe mocked
  {
    main.exec(`ALTER TABLE user_billing ADD COLUMN preferred_activate_id TEXT; ALTER TABLE user_billing ADD COLUMN last_company_switch_at TEXT;`); // (plan_unit_cents: migration 0069, applied above)
    main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u9', 'Mover', 'mover@example.com', '2026-11-01', '2026-11-01')`).run();
    main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at, active) VALUES ('pm1', 'u9', 'One', 'pm-one', '2026-11-01', 1), ('pm2', 'u9', 'Two', 'pm-two', '2026-11-02', 0)`).run();
    main.prepare(`INSERT INTO user_billing (user_id, subscription_status, stripe_subscription_id, subscribed_company_count) VALUES ('u9', 'active', 'sub_1', 1)`).run();
    const p50 = { id: "price_50", product: "prod_plan", unitAmount: 5000, currency: "usd", interval: "month", intervalCount: 1 };
    let p20 = { id: "price_20", product: "prod_plan", unitAmount: 2000, currency: "usd", interval: "month", intervalCount: 1 };
    const sub = (id: string, status: string, quantity: number, price = p50): PlanSubscription => ({ id, customer: `cus_${id}`, status, item: { id: `si_${id}`, quantity, price } });
    const p19 = { ...p50, id: "price_19", unitAmount: 1900 };
    const pYear = { ...p50, id: "price_year", unitAmount: 50000, interval: "year" };
    const subs = [sub("sub_1", "active", 1), sub("sub_2", "trialing", 3), sub("sub_3", "past_due", 1), sub("sub_4", "active", 2, p20 as any), sub("sub_5", "active", 1, p20 as any), sub("sub_6", "active", 1, p19 as any), sub("sub_7", "active", 1, pYear as any)];
    const updates: any[] = [];
    planMoveStripe.price = async () => p20;
    planMoveStripe.subscriptions = async (_env, product, statuses) => (ok(product === "prod_plan" && statuses.includes("past_due"), "plan move: the plan's product, past-due ones read too"), subs);
    planMoveStripe.update = async (_env, o) => void updates.push(o);
    env.STRIPE_SECRET_KEY = "sk_test_x";
    env.STRIPE_PRICE_COMPANY = "price_20";
    ok(monthlyOf({ ...p50, interval: "year", unitAmount: 60000 }, 1) === 5000 && monthlyOf({ ...p50, unitAmount: null }, 1) === null, "plan move: a yearly price per month; unknown stays unknown");
    ok(planMoveOf(sub("sub_x", "unpaid", 5), p20 as any).action === "skip", "plan move: unpaid is skipped by default");
    const dry = await call("POST", "/admin/api/billing/plan-move", { body: {} });
    const by = (id: string) => dry.data.moves.find((m: any) => m.subscription === id);
    ok(dry.status === 200 && dry.data.apply === false && !dry.data.error && updates.length === 0, "plan move: a dry run changes nothing", dry.data);
    ok(
      JSON.stringify([by("sub_1").from, by("sub_1").to, by("sub_1").monthlyChange, by("sub_1").action]) ===
        JSON.stringify([{ price: "price_50", unitAmount: 5000, currency: "usd", quantity: 1, monthly: 5000 }, { price: "price_20", unitAmount: 2000, currency: "usd", quantity: 2, monthly: 4000 }, -1000, "move"]),
      "plan move: 1 company for $50 becomes 2 for $40",
      by("sub_1")
    );
    ok(by("sub_2").to.quantity === 3 && by("sub_2").to.monthly === 6000 && by("sub_2").monthlyChange === -9000, "plan move: 3 companies keep their count at $20 each");
    ok(by("sub_3").action === "skip" && /past_due/.test(by("sub_3").flag) && by("sub_3").to.quantity === 2, "plan move: past-due listed and flagged, not moved by default");
    ok(by("sub_4").action === "nothing to do", "plan move: already on $20 with 2 companies: nothing to do");
    ok(by("sub_5").action === "nothing to do" && by("sub_5").to.quantity === 1 && by("sub_5").to.monthly === 2000 && by("sub_5").monthlyChange === 0, "plan move: $20 × 1 (started at $20) stays 1 company: nobody gets a second one they didn't ask for", by("sub_5"));
    ok(by("sub_6").action === "nothing to do" && by("sub_6").to.quantity === 1, "plan move: a lower price a company stays as it is");
    ok(by("sub_7").action === "skip" && /not a monthly USD price/.test(by("sub_7").flag), "plan move: a yearly price is left alone, flagged", by("sub_7"));
    ok(dry.data.totals.toMove === 2 && dry.data.totals.monthlyChange === -10000, "plan move: totals", dry.data.totals);
    // Not before STRIPE_PRICE_COMPANY is the $20 price
    p20 = { ...p20, unitAmount: 5000 };
    const early = await call("POST", "/admin/api/billing/plan-move", { body: { apply: true } });
    ok(early.status === 409 && /isn't \$20\.00 a month yet/.test(early.data.error) && updates.length === 0, "plan move: refused while the price isn't $20", early.data);
    p20 = { ...p20, unitAmount: 2000 };
    // Apply: active and trialing; our slots follow, so the second company is active at once
    const applied = await call("POST", "/admin/api/billing/plan-move", { body: { apply: true } });
    ok(applied.status === 200 && JSON.stringify(updates) === JSON.stringify([{ subscription: "sub_1", item: "si_sub_1", price: "price_20", quantity: 2 }, { subscription: "sub_2", item: "si_sub_2", price: "price_20", quantity: 3 }]), "plan move: the item's price and quantity at Stripe", updates);
    const moved = main.prepare(`SELECT subscribed_company_count AS n, plan_unit_cents AS unit, plan_legacy_until AS until FROM user_billing WHERE user_id = 'u9'`).get() as any;
    const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
    ok(moved.until === nextMonth, "plan move: the old $50 included usage runs to the end of this month", moved);
    ok(moved.n === 2 && moved.unit === 2000, "plan move: our record has 2 slots and the $20 price (its included usage: $10)", moved);
    ok(applied.data.moves.filter((m: any) => m.done).length === 2 && !applied.data.moves.some((m: any) => m.error), "plan move: done, no errors", applied.data.moves);
    updates.length = 0;
    await call("POST", "/admin/api/billing/plan-move", { body: { apply: true, includePastDue: true } });
    ok(updates.some((u) => u.subscription === "sub_3" && u.quantity === 2), "plan move: past-due ones only with includePastDue");
    main.exec(`DELETE FROM "company" WHERE user_id = 'u9'; DELETE FROM user_billing WHERE user_id = 'u9'; DELETE FROM "user" WHERE id = 'u9';`);
    delete env.STRIPE_SECRET_KEY;
    delete env.STRIPE_PRICE_COMPANY;
  }
  // Eval companies
  const made = await call("POST", "/admin/api/eval/company", { body: { name: "Kettle & Kiln", description: "Made-up pottery studio", tier: "paid", documents: [{ title: "a.md", content: "x" }] } });
  ok(made.status === 200 && /^ev-[0-9a-f]{10}$/.test(made.data.slug), "eval company made", made);
  const evalRow = main.prepare(`SELECT c.user_id, c.active, e.tier FROM "company" c JOIN eval_company e ON e.id = c.id WHERE c.id = ?`).get(made.data.id) as any;
  ok(evalRow?.user_id === EVAL_USER_IDS.paid && evalRow.active === 1 && evalRow.tier === "paid", "eval company: owned by the paid eval user, active", evalRow);
  const evalBilling = main.prepare(`SELECT subscription_status, stripe_customer_id FROM user_billing WHERE user_id = ?`).get(EVAL_USER_IDS.paid) as any;
  ok(evalBilling?.subscription_status === "active" && evalBilling.stripe_customer_id === null, "eval user: active plan without Stripe");
  ok(doCalls.some((c) => c.path === "/admin/eval-init" && c.body.companyId === made.data.id && c.body.documents.length === 1), "eval company: its Durable Object set up (no setup tasks)");
  ok((await call("POST", "/admin/api/eval/company", { body: { name: "x", tier: "gold" } })).status === 400, "eval company: unknown tier refused");
  const companies = () => (main.prepare(`SELECT COUNT(*) AS n FROM "company"`).get() as any).n;
  const before2 = companies();
  const badDocs = await call("POST", "/admin/api/eval/company", { body: { name: "x", tier: "free", documents: [{ title: "a.md" }] } });
  ok(badDocs.status === 400 && companies() === before2, "eval company: bad documents refused before anything is made", badDocs.data);
  const tooMany = await call("POST", "/admin/api/eval/company", { body: { name: "x", tier: "free", documents: Array.from({ length: 21 }, (_, i) => ({ title: `d${i}`, content: "x" })) } });
  ok(tooMany.status === 400 && companies() === before2, "eval company: more than 20 documents refused");
  evalInitFails = true;
  const half = await call("POST", "/admin/api/eval/company", { body: { name: "Half Co", tier: "free" } });
  evalInitFails = false;
  ok(half.status === 500 && companies() === before2, "eval company: when its Durable Object can't be set up, the company is removed again", half.data);
  ok(doCalls.some((c) => c.path === "/destroy"), "... and its Durable Object wiped");
  const free = await call("POST", "/admin/api/eval/company", { body: { name: "Small Co", tier: "free" } });
  ok(free.status === 200, "a free eval company");
  const listed = await call("GET", "/admin/api/eval/companies");
  ok(listed.data.companies.length === 2, "eval companies listed");
  // An MCP token for an eval run: only for eval companies, pinned to it
  const noTok = await call("POST", "/admin/api/eval/company/co1/mcp-token");
  ok(noTok.status === 404 && !(main.prepare(`SELECT COUNT(*) AS n FROM mcp_grant WHERE company_id = 'co1'`).get() as any).n, "eval token: refused for a customer company (no grant made)");
  const tok = await call("POST", `/admin/api/eval/company/${made.data.id}/mcp-token`);
  ok(tok.status === 200 && /^opev_/.test(tok.data.token) && tok.data.mcp === "https://openpolsia.com/mcp", "eval token: made, for the /mcp resource", tok.data);
  const tokRow = main.prepare(`SELECT g.user_id, g.company_id, g.client_id, t.expires_at, t.resource FROM mcp_grant g JOIN mcp_token t ON t.grant_id = g.id WHERE g.revoked_at IS NULL AND g.company_id = ?`).all(made.data.id) as any[];
  ok(tokRow.length === 1 && tokRow[0].user_id === EVAL_USER_IDS.paid && tokRow[0].client_id === "eval-runner" && tokRow[0].expires_at < Date.now() + 4 * 3600_000, "eval token: the eval owner's grant, pinned to the company, one short-lived token", tokRow);
  const grantFor = await grantForAccessToken(DB, tok.data.token, "https://openpolsia.com/mcp");
  ok("grant" in grantFor && grantFor.grant.company_id === made.data.id, "eval token: works on /mcp for that company");
  const tok2 = await call("POST", `/admin/api/eval/company/${made.data.id}/mcp-token`);
  ok(tok2.status === 200 && "error" in (await grantForAccessToken(DB, tok.data.token, "https://openpolsia.com/mcp")), "eval token: a new one revokes the earlier one");
  const refuse = await call("DELETE", "/admin/api/eval/company/co1");
  ok(refuse.status === 404 && (main.prepare(`SELECT COUNT(*) AS n FROM "company" WHERE id = 'co1'`).get() as any).n === 1, "DELETE refuses a customer company (and leaves it alone)");
  const del = await call("DELETE", `/admin/api/eval/company/${made.data.id}`);
  ok(del.status === 200 && (main.prepare(`SELECT COUNT(*) AS n FROM "company" WHERE id = ?`).get(made.data.id) as any).n === 0, "DELETE removes an eval company");
  ok((main.prepare(`SELECT deleted_at FROM eval_company WHERE id = ?`).get(made.data.id) as any).deleted_at, "the eval_company row stays (marked deleted)");
  ok("error" in (await grantForAccessToken(DB, tok2.data.token, "https://openpolsia.com/mcp")), "DELETE revokes its eval token");
  ok((await call("DELETE", `/admin/api/eval/company/${made.data.id}`)).status === 404, "deleting it again: not found");

  // ---------- Metrics leave eval companies out ----------
  console.log("metrics");
  const now = new Date().toISOString();
  main.exec("DELETE FROM usage_event");
  main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u2', 'A', 'a@example.com', ?1, ?1), ('u3', 'B', 'b@example.com', ?1, ?1)`).run(now);
  const ins = main.prepare(`INSERT INTO usage_event (id, created_at, company_id, kind, cost_usd) VALUES (?, ?, ?, ?, ?)`);
  ins.run("x1", now, "co1", "chat", 1.0);
  ins.run("x2", now, "co1", "task", 2.0);
  ins.run("x3", now, "co1", "admin_task", 0.5);
  ins.run("x4", now, made.data.id, "task", 4.0); // a deleted eval company
  ins.run("x5", now, free.data.id, "chat", 8.0);
  ins.run("x6", now, free.data.id, "parallel_search", 16.0);
  ins.run("x7", now, "co1", "parallel_search", 0.25);
  ins.run("x8", now, free.data.id, "task_failed", 0);
  const w = (await windowStats({ DB } as any, new Date(Date.now() - 3600_000).toISOString())) as any;
  ok(w.cost === 3.25, "daily report: customers' cost leaves out eval companies and admin runs", w);
  ok(w.admin_cost === 28.5, "daily report: admin & eval cost on its own line (admin runs + everything eval companies cost)", w);
  ok(w.signups === 2, "daily report: sign-ups leave out the eval users", w);
  ok(!(main.prepare(`SELECT id FROM usage_event WHERE ${notEvalCompany("company_id")}`).all() as any[]).some((r) => r.id === "x4"), "notEvalCompany: a deleted eval company stays left out");
  ok((main.prepare(`SELECT COUNT(*) AS n FROM usage_event WHERE ${notEvalCompany("company_id")}`).get() as any).n === 4, "notEvalCompany: only the customer's rows", main.prepare("SELECT id FROM usage_event").all());

  // ---------- Sign-ups by source (signup-source.ts) ----------
  console.log("sign-ups by source");
  {
    const day = (ago: number) => new Date(Date.now() - ago * 86400_000).toISOString();
    const user = main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`);
    const src = main.prepare(
      `INSERT INTO signup_source (user_id, created_at, referrer_host, search_term, landing_path, utm_source, utm_medium, utm_campaign, mcp_client) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const rows: [string, number, (string | null)[]][] = [
      // id, days ago, [referrer, search, path, utm_source, utm_medium, utm_campaign, client]
      ["s1", 0, ["polsia.com", null, "/", null, null, null, null]],
      ["s2", 0, ["google.com", "Polsia alternative", "/", null, null, null, null]],
      ["s3", 1, [null, null, "/pricing", "x", "cpc", "polsia-ads", null]],
      ["s4", 1, [null, null, "/oauth/authorize", null, null, null, "Claude"]],
      ["s5", 1, ["claude.ai", null, "/oauth/authorize", null, null, null, "Claude"]],
      ["s6", 2, ["chatgpt.com", null, "/", null, null, null, null]],
      ["s7", 2, ["chatgpt.com", null, "/", null, null, null, "Cursor"]],
      ["s8", 2, [null, null, "/", null, null, null, null]],
      ["s9", 2, [null, null, "/", null, null, null, "Cursor"]],
      ["s10", 3, ["acme.openpolsia.app", null, "/", null, null, null, null]],
      ["s11", 40, ["polsia.com", null, "/", null, null, null, null]]
    ];
    for (const [id, ago, v] of rows) {
      user.run(id, id, `${id}@example.com`, day(ago), day(ago));
      src.run(id, day(ago), ...v);
    }
    user.run("s12", "s12", "s12@example.com", day(0), day(0)); // no row: from before tracking
    const res = await call("GET", "/admin/api/signup-sources");
    const r = res.data;
    const by = Object.fromEntries((r?.bySource ?? []).map((x: any) => [x.source, x.signups]));
    ok(res.status === 200 && r.days === 30, "GET /admin/api/signup-sources: the last 30 days", r);
    ok(by["polsia-related"] === 3 && r.polsiaRelated === 3, "polsia-related: the referrer host, the search term or a utm value has polsia (older than 30 days left out)", by);
    ok(by["MCP client: Claude"] === 2, "OAuth as the first visit: the MCP client (also with the client's site as referrer)", by);
    ok(by["chatgpt.com"] === 2, "a referrer host comes before a client added later", by);
    ok(by["MCP client: Cursor"] === 1 && by["direct"] === 1, "no referrer: the client added later, else direct", by);
    ok(by["acme.openpolsia.app"] === 1, "our own openpolsia.app hosts aren't polsia-related", by);
    ok(by["unknown"] >= 1 && r.unknown === by["unknown"], "users without a row: unknown", by);
    const evalIds = Object.values(EVAL_USER_IDS) as string[];
    const evalInWindow = (main.prepare(`SELECT COUNT(*) n FROM "user" WHERE createdAt >= ? AND id IN (${evalIds.map(() => "?").join(",")})`).get(r.since, ...evalIds) as any).n;
    const allInWindow = (main.prepare(`SELECT COUNT(*) n FROM "user" WHERE createdAt >= ?`).get(r.since) as any).n;
    ok(evalInWindow > 0 && r.total === allInWindow - evalInWindow, "eval users left out", { evalInWindow, allInWindow, total: r.total });
    ok(r.total === (r.bySource as any[]).reduce((a: number, x: any) => a + x.signups, 0), "the totals add up", r);
    const today = day(0).slice(0, 10);
    ok(
      (r.perDay as any[]).find((x) => x.day === today && x.source === "polsia-related")?.signups === 2 && r.perDay[0].day >= r.perDay[r.perDay.length - 1].day,
      "per day and source, newest first",
      r.perDay
    );
    ok((await signupSources(DB, 60)).polsiaRelated === 4, "a longer window has the older one");
    ok((await call("GET", "/admin/api/signup-sources", { token: null })).status === 401, "the endpoint needs the admin");
    ok(
      sourceGroup({ tracked: true, referrer_host: null, search_term: null, landing_path: "/", utm_source: "newsletter", utm_medium: null, utm_campaign: null, mcp_client: null }) === "utm: newsletter",
      "no referrer, a utm_source: that"
    );
    const html = signupSourcesSection({ ...r, bySource: [{ source: "<b>x</b>", signups: 1 }] });
    ok(html.includes("Sign-ups by source") && html.includes("&lt;b&gt;x&lt;/b&gt;") && !html.includes("<b>x</b>"), "the metrics section: escaped");
    ok(signupSourcesSection(null).includes("migration 0046"), "the metrics section without the table says so");
  }

  // ---------- Campaigns and ?ref= links (signup-source.ts campaignReport) ----------
  console.log("campaigns and ?ref= links");
  {
    const now = Date.now();
    const day = (ago: number) => new Date(now - ago * 86400_000).toISOString();
    const user = main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)`);
    const grant = main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) VALUES (?, ?, NULL, 'full', 'c', 'Claude', ?, ?)`);
    const touch = (o: Record<string, string>) => `op_src=${Buffer.from(JSON.stringify(o)).toString("base64url")}`;
    // c1, c2 this week from the bio link; c3 the week before; c4 by ?ref= only; c5 by the AI's ?ref=; the owner left out
    const people: [string, number, Record<string, string> | null, string | null][] = [
      ["c1", 0, { uc: "bio", us: "x" }, "start"],
      ["c2", 1, { uc: "bio", rf: "x-bio" }, null],
      ["c3", 9, { uc: "bio" }, "start"],
      ["c4", 2, { rf: "x-bio" }, "start"],
      ["c5", 3, null, "poke"],
      ["c6", 0, { uc: "bio" }, "start"]
    ];
    for (const [id, ago, t, ref] of people) {
      user.run(id, id, id === "c6" ? "owner@example.com" : `${id}@example.com`, day(ago), day(ago));
      if (t) await recordSignupSource(DB, id, touch(t));
      if (ref) grant.run(`g-${id}`, id, day(ago), ref);
    }
    ok((main.prepare(`SELECT ref FROM signup_source WHERE user_id = 'c2'`).get() as any).ref === "x-bio", "?ref= stored with the sign-up");
    const r = await campaignReport(DB, 7, now, ["owner@example.com"]);
    const row = (rows: any[], name: string) => rows.find((x) => x.name === name);
    ok(JSON.stringify(row(r.byCampaign, "bio")) === JSON.stringify({ name: "bio", signups: 2, connected: 1, signupsBefore: 1, connectedBefore: 1 }), "by utm_campaign: this week, connected, the week before; the owner left out", r.byCampaign);
    ok(row(r.byRef, "x-bio")?.signups === 2 && row(r.byRef, "x-bio")?.connected === 1, "by ?ref=: the landing address's first", r.byRef);
    ok(row(r.byRef, "poke")?.signups === 1 && row(r.byRef, "start")?.signups === 1, "else the AI connection's ?ref=", r.byRef);
    ok(r.byCampaign[r.byCampaign.length - 1].name === NONE, "none last", r.byCampaign);
    ok(!JSON.stringify(r).includes("@"), "counts only");
    const html = campaignSection({ ...r, byCampaign: [{ name: "<b>x</b>", signups: 1, connected: 0, signupsBefore: 0, connectedBefore: 0 }] });
    ok(html.includes("utm_campaign") && html.includes("?ref=") && html.includes("&lt;b&gt;x&lt;/b&gt;") && !html.includes("<b>x</b>"), "the metrics section: both tables, escaped");
    ok(campaignSection(null).includes("0138"), "the metrics section without the column says so");
    // (gone again: the funnel per source counts first connections)
    const ids = people.map(([id]) => `'${id}'`).join(", ");
    main.exec(`DELETE FROM mcp_grant WHERE user_id IN (${ids}); DELETE FROM signup_source WHERE user_id IN (${ids}); DELETE FROM "user" WHERE id IN (${ids})`);
  }

  // ---------- The funnel per source (source-funnel.ts) ----------
  console.log("funnel by source");
  {
    const NOW = Date.now();
    const iso = (agoDays: number, plusDays = 0) => new Date(NOW - agoDays * 86400_000 + plusDays * 86400_000).toISOString();
    const user = main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt, brand) VALUES (?, ?, ?, ?, ?, ?)`);
    const company = main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)`);
    const grant = main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) VALUES (?, ?, NULL, 'full', ?, ?, ?, ?)`);
    const callAt = main.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, 'x', ?, 'x', 'whoami', NULL, 1, 5)`);
    const charge = main.prepare(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES (?, ?, ?, 'usd', ?, ?, ?)`);
    // f1: from a store (mcp-so) on Firmkit, all the way, active in week 2
    user.run("f1", "F1", "f1@example.com", iso(20), iso(20), "firmkit");
    grant.run("g1", "f1", "dcr-claude", "Claude", iso(20), "mcp-so");
    grant.run("g1b", "f1", "dcr-cursor", "Cursor", iso(5), null); // a later connection: not the source
    company.run("cf1", "f1", "F1 Co", "f1-co", iso(20));
    FACTS.cf1 = { live: true, signup: true };
    charge.run("ch1", "cf1", "live", 1900, iso(2), iso(2));
    callAt.run(iso(20, 10), "g1b");
    // f2: Claude Code (its server name dropped), live, a test charge only, used on day 3 only
    user.run("f2", "F2", "f2@example.com", iso(16), iso(16), null);
    grant.run("g2", "f2", "dcr-cc", "Claude Code (my secret project)", iso(16), null);
    company.run("cf2", "f2", "F2 Co", "f2-co", iso(16));
    company.run("cf2b", "f2", "F2 Second", "f2-second", iso(15));
    FACTS.cf2b = { live: true, signup: false };
    charge.run("ch2", "cf2", "test", 500, iso(3), iso(3));
    callAt.run(iso(16, 3), "g2");
    callAt.run(iso(16, 15), "g2"); // after week 2
    // f3: ChatGPT by its CIMD client, no company yet
    user.run("f3", "F3", "f3@example.com", iso(3), iso(3), null);
    grant.run("g3", "f3", "https://chatgpt.com/oauth/client.json", "Some name", iso(3), null);
    // f4: first connected 40 days ago (a new grant since): outside 30 days
    user.run("f4", "F4", "f4@example.com", iso(40), iso(40), null);
    grant.run("g4", "f4", "dcr-claude", "Claude", iso(40), null);
    grant.run("g4b", "f4", "dcr-claude", "Claude", iso(1), null);
    // f5: an eval user
    grant.run("g5", EVAL_USER_IDS.paid, "dcr-claude", "Claude", iso(2), "mcp-so");
    // f6: Claude Code on Firmkit, its company's DO can't be read
    user.run("f6", "F6", "f6@example.com", iso(10), iso(10), "firmkit");
    grant.run("g6", "f6", "dcr-cc", "Claude Code (other)", iso(10), null);
    company.run("cf6", "f6", "F6 Co", "f6-co", iso(10));
    FACTS.cf6 = "boom";
    // f7: a store, a live charge with nothing captured (no sale)
    user.run("f7", "F7", "f7@example.com", iso(1), iso(1), null);
    grant.run("g7", "f7", "dcr-x", "<b>Bot</b>", iso(1), "smithery");
    company.run("cf7", "f7", "F7 Co", "f7-co", iso(1));
    charge.run("ch7", "cf7", "live", 0, iso(1), iso(1));
    // f8: a client without a name
    user.run("f8", "F8", "f8@example.com", iso(2), iso(2), null);
    grant.run("g8", "f8", "dcr-y", "", iso(2), null);

    const res = await call("GET", "/admin/api/source-funnel");
    const r = res.data;
    const row = (source: string, brand: string) => (r?.bySource ?? []).find((x: any) => x.source === source && x.brand === brand);
    const counts = (x: any) => x && [x.connected, x.company, x.live, x.signup, x.sale, x.week2, x.week2Eligible];
    ok(res.status === 200 && r.days === 30, "GET /admin/api/source-funnel: the last 30 days", r);
    ok(eq(counts(row("?ref=mcp-so", "firmkit")), [1, 1, 1, 1, 1, 1, 1]), "a store's ref is the source; company, live, sign-up, sale, week 2 (any of the founder's grants)", row("?ref=mcp-so", "firmkit"));
    ok(eq(counts(row("Claude Code", "openpolsia")), [1, 1, 1, 0, 0, 0, 1]), "no ref: the client, without its (...) suffix; live from any company; a test charge is no sale; a call on day 3 or 15 isn't week 2", row("Claude Code", "openpolsia"));
    ok(eq(counts(row("Claude Code", "firmkit")), [1, 1, 0, 0, 0, 0, 0]), "split by brand; before day 14: no week 2 yet", row("Claude Code", "firmkit"));
    ok(eq(counts(row("ChatGPT", "openpolsia")), [1, 0, 0, 0, 0, 0, 0]), "ChatGPT by its client id", r.bySource);
    ok(eq(counts(row("?ref=smithery", "openpolsia")), [1, 1, 0, 0, 0, 0, 0]), "a live charge with nothing captured is no sale", row("?ref=smithery", "openpolsia"));
    ok(!!row("(none)", "openpolsia"), "a client without a name: (none)", r.bySource);
    ok(r.total.connected === 6 && !r.bySource.some((x: any) => x.source === "Claude"), "first connections in the window only: older founders and eval users left out", r.bySource);
    ok(r.companiesUnread === 1, "a company whose DO can't be read is counted as unread", r.companiesUnread);
    ok(r.total.connected === r.byWeek.reduce((a: number, w: any) => a + w.connected, 0) && r.byWeek[0].week >= r.byWeek[r.byWeek.length - 1].week, "per week, newest first, adding up", r.byWeek);
    ok(r.byWeek.every((w: any) => new Date(w.week + "T00:00:00Z").getUTCDay() === 1), "weeks start on Monday", r.byWeek);
    const longer = await sourceFunnel(env, { days: 60, now: NOW });
    const f4 = longer.bySource.find((x) => x.source === "Claude");
    ok(f4?.connected === 1 && f4.week2Eligible === 0, "60 days: the older founder is in, but week 2 isn't counted once the call log no longer has it", f4);
    ok(eq(weekOf("2026-12-06T23:00:00.000Z"), "2026-11-30") && eq(weekOf("2026-11-30T00:00:00.000Z"), "2026-11-30"), "weekOf: the Monday");
    ok(sourceOf({ ref: null, client_id: "x", client_name: "ChatGPT" }) === "ChatGPT" && sourceOf({ ref: "a-b", client_id: "x", client_name: "Claude" }) === "?ref=a-b", "sourceOf: ref first, ChatGPT by name");
    ok((await call("GET", "/admin/api/source-funnel", { token: null })).status === 401, "the endpoint needs the admin");

    const html = sourceFunnelSection(r);
    ok(html.includes("Funnel by source") && html.includes("?ref=mcp-so") && html.includes("1/1"), "the metrics section: sources and week 2", html.slice(0, 400));
    ok(!/example\.com|F\d Co|my secret project/.test(html), "the metrics section: no emails, company names or client suffixes");
    ok(!html.includes("<b>Bot</b>") || html.includes("&lt;b&gt;"), "the metrics section: escaped");
    ok(html.includes("1 companies not read"), "the metrics section: says when companies weren't read");
    const empty = sourceFunnelSection({ ...r, bySource: [], byWeek: [], companiesUnread: 0 });
    ok(empty.includes("None yet") && !empty.includes("not read"), "the metrics section without founders");
    ok(sourceFunnelSection(null).includes("Not available"), "the metrics section when the query failed");
    const mail = funnelEmailHTML(r);
    ok(mail.includes("Funnel by source, 30 days") && mail.includes("?ref=mcp-so") && !/example\.com/.test(mail), "the daily report: the funnel, counts only", mail.slice(0, 300));
    ok(funnelEmailHTML(null) === "" && funnelEmailHTML({ ...r, total: { ...r.total, connected: 0 } }) === "", "the daily report: nothing without connections");

    // In the company DO
    const doDb = new DatabaseSync(":memory:");
    const sql = shim(doDb);
    ok(eq(companyFunnelFacts(sql), { live: false, signup: false }), "DO facts: no tables, nothing reached");
    doDb.exec(`CREATE TABLE app_version (id TEXT, app TEXT, env TEXT);
      CREATE TABLE an_day (app TEXT, env TEXT, day TEXT, forms INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE an_dim (app TEXT, env TEXT, day TEXT, kind TEXT, key TEXT, n INTEGER)`);
    doDb.exec(`INSERT INTO app_version VALUES ('v1', 'site', 'preview'); INSERT INTO an_day VALUES ('site', 'preview', '2026-12-01', 3);`);
    ok(eq(companyFunnelFacts(sql), { live: false, signup: false }), "DO facts: a preview and its forms don't count");
    doDb.exec(`INSERT INTO app_version VALUES ('v2', 'site', 'production'); INSERT INTO an_dim VALUES ('site', 'production', '2026-12-01', 'api', 'POST /signup', 1);`);
    ok(eq(companyFunnelFacts(sql), { live: true, signup: true }), "DO facts: a live version; a POST /signup to the live app");
    doDb.exec(`DELETE FROM an_dim; INSERT INTO an_day VALUES ('site', 'production', '2026-12-02', 1);`);
    ok(companyFunnelFacts(sql).signup, "DO facts: a form post to the live app");
    // As it is stored now: a row of counts a day (analytics.ts)
    const now = shim(new DatabaseSync(":memory:"));
    ensureAnalytics(now);
    const post = { app: "site", path: "/signup", method: "POST", status: 200, agent: "human", api: true };
    const at = Date.now();
    applyHits(now, [{ ...post, env: "preview", at }], at);
    ok(!companyFunnelFacts(now).signup, "DO facts: a preview's POST /signup doesn't count");
    applyHits(now, [{ ...post, env: "production", at }], at);
    ok([...now.exec("SELECT 1 FROM an_dim")].length === 0 && companyFunnelFacts(now).signup, "DO facts: a POST /signup, counted in a day's row");
  }

  // ---------- Weekly active founders (retention.ts) ----------
  console.log("weekly active founders");
  {
    ok(["deployApp", "writeFile", "editFile", "sendMail", "proposeCard", "setupDomain", "stripeWrite", "upload", "decideCard"].every(isDoingTool), "doing: deploy, write, send, card, domain, payments, an upload, a decision");
    ok(!["whoami", "listApps", "readFile", "overview", "stripeStatus", "switchCompany", "pendingApprovals", "nope"].some(isDoingTool), "not doing: reads, switching company, unknown tools");

    const wdb = mainDb();
    for (const m of ["0063_trial_funnel", "0067_founder_activity", "0068_user_country"]) wdb.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
    const WDB = d1(wdb);
    // Wednesday; this week from Monday 7 Dec, the call log read from 12 Nov
    const NOW = Date.parse("2026-12-09T12:00:00.000Z");
    const user = wdb.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, '2026-09-01', '2026-09-01')`);
    const company = wdb.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at, active) VALUES (?, ?, ?, ?, '2026-09-01', 1)`);
    const billing = wdb.prepare(`INSERT INTO user_billing (user_id, subscription_status, trial_ends_at) VALUES (?, 'active', ?)`);
    const grant = wdb.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', ?, ?, ?)`);
    const callAt = wdb.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, NULL, ?, 5)`);
    const stored = wdb.prepare(`INSERT INTO founder_activity_day (day, user_id, doing_calls, read_calls, tools, companies) VALUES (?, ?, ?, ?, ?, ?)`);
    // f1: first doing call in the rollup (4 Nov), again a week later, and this week
    user.run("w1", "W1", "w1@example.com");
    company.run("cw1", "w1", "Kite Co", "kite-co");
    billing.run("w1", null);
    grant.run("gw1", "w1", "dcr-claude", "Claude", "2026-11-03T09:00:00.000Z");
    stored.run("2026-11-04", "w1", 2, 3, "deployApp,writeFile", "cw1");
    callAt.run("2026-11-12T10:00:00.000Z", "cw1", "gw1", "Claude", "deployApp", 1);
    callAt.run("2026-12-08T10:00:00.000Z", "cw1", "gw1", "Claude", "whoami", 1);
    callAt.run("2026-12-08T11:00:00.000Z", "cw1", "gw1", "Claude", "sendMail", 1);
    // f2: only reads this week, a failed deploy, a company switch; an old
    // doing call before the live window that the rollup doesn't have
    user.run("w2", "W2", "w2@example.com");
    company.run("cw2", "w2", "Read Co", "read-co");
    grant.run("gw2", "w2", "dcr-cc", "Claude Code (side project)", "2026-11-20T09:00:00.000Z");
    for (const [tool, okv] of [["whoami", 1], ["listApps", 1], ["deployApp", 0], ["switchCompany", 1]] as const) callAt.run("2026-12-08T09:00:00.000Z", "cw2", "gw2", "Claude Code (side project)", tool, okv);
    callAt.run("2026-11-05T09:00:00.000Z", "cw2", "gw2", "Claude Code (side project)", "deployApp", 1);
    // f3: connected 24 Nov, an upload the next day, then the week after, on trial
    user.run("w3", "W3", "w3@example.com");
    company.run("cw3", "w3", "Trial Co", "trial-co");
    billing.run("w3", "2026-12-10T00:00:00.000Z");
    grant.run("gw3", "w3", "https://chatgpt.com/oauth/client.json", "ChatGPT", "2026-11-24T09:00:00.000Z");
    callAt.run("2026-11-25T09:00:00.000Z", "cw3", "gw3", "ChatGPT", "upload", 1);
    callAt.run("2026-12-02T09:00:00.000Z", "cw3", "gw3", "ChatGPT", "writeFile", 1);
    callAt.run("2026-12-04T09:00:00.000Z", "cw3", "gw3", "ChatGPT", "writeFile", 1);
    callAt.run("2026-12-04T10:00:00.000Z", "cw3", "gw3", "ChatGPT", "promoteApp", 1);
    // f4: connected before the data starts: in the weeks, in no cohort
    user.run("w4", "W4", "w4@example.com");
    grant.run("gw4", "w4", "dcr-claude", "Claude", "2026-09-01T09:00:00.000Z");
    callAt.run("2026-11-20T09:00:00.000Z", "", "gw4", "Claude", "createCompany", 1);
    // A deleted founder, in the rollup only
    stored.run("2026-10-27", "gone", 1, 0, "deployApp", "");
    // Left out: the owner, an eval user, an agent trial's placeholder user
    user.run("wo", "Owner", "Admin@Example.com");
    company.run("cwo", "wo", "Owner Co", "owner-co");
    billing.run("wo", null);
    grant.run("gwo", "wo", "dcr-claude", "Claude", "2026-11-15T09:00:00.000Z");
    user.run(EVAL_USER_IDS.paid, "Eval", "eval-paid@evals.openpolsia.invalid");
    company.run("cwe", EVAL_USER_IDS.paid, "Eval Co", "eval-co");
    billing.run(EVAL_USER_IDS.paid, null);
    grant.run("gwe", EVAL_USER_IDS.paid, "dcr-claude", "Claude", "2026-11-15T09:00:00.000Z");
    user.run("wt", "Trial", "trial-abc@trial.invalid");
    grant.run("gwt", "wt", "dcr-claude", "Claude", "2026-11-15T09:00:00.000Z");
    for (const g of ["gwo", "gwe", "gwt"]) callAt.run("2026-12-08T09:00:00.000Z", "cwo", g, "Claude", "deployApp", 1);
    stored.run("2026-11-04", "wo", 5, 0, "deployApp", "cwo");

    const wenv = { DB: WDB, ADMIN_EMAILS: "admin@example.com, other@example.com" };
    const r = await retentionReport(wenv, { now: NOW });
    const wk = (w: string) => r.weeks.find((x) => x.week === w);
    const counts = (w: string) => wk(w) && [wk(w)!.doing, wk(w)!.readOnly, wk(w)!.doingCalls];
    ok(r.weeks.length === 13 && r.weeks[0].week === "2026-12-07" && r.weeks[0].partial && r.weeks[12].week === "2026-09-14", "13 weeks from this Monday back, this one so far", r.weeks.map((w) => w.week));
    ok(eq(counts("2026-12-07"), [1, 1, 1]), "this week: one founder doing (the owner, eval and trial left out), one only reading (a failed deploy and a switch are no doing)", wk("2026-12-07"));
    ok(eq(counts("2026-11-30"), [1, 0, 3]) && eq(counts("2026-11-23"), [1, 0, 1]) && eq(counts("2026-11-16"), [1, 0, 1]) && eq(counts("2026-11-09"), [1, 0, 1]), "the weeks in the call log", r.weeks.slice(1, 5));
    ok(eq(counts("2026-11-02"), [1, 0, 2]), "older weeks from the rollup only (a call log row there is not counted twice nor instead; the owner's rollup row left out)", wk("2026-11-02"));
    ok(eq(counts("2026-10-26"), [1, 0, 1]), "a deleted founder's rollup row still counts", wk("2026-10-26"));
    ok(eq(r.waf, { last7: 2, prior7: 1, readOnly7: 1 }), "WAF: the last 7 days against the 7 before", r.waf);
    ok(r.dataSince === "2026-10-27" && r.rollup, "data since the oldest rollup day", r.dataSince);
    const co = (w: string) => r.cohorts.find((c) => c.week === w);
    ok(eq(co("2026-11-02"), { week: "2026-11-02", founders: 1, w1: 1, w2: 0, w4: 0 }), "cohort: first doing week from the rollup, active in week +1 only", co("2026-11-02"));
    ok(eq(co("2026-11-23"), { week: "2026-11-23", founders: 1, w1: 1, w2: null, w4: null }), "cohort: weeks not over yet are null", co("2026-11-23"));
    ok(co("2026-11-16")?.founders === 0 && co("2026-10-26")?.founders === 0, "cohort: founders connected before the data starts (or gone) are in none", r.cohorts);
    ok(eq(r.active.map((a) => [a.userId, a.doingCalls, a.lastTool, a.client, a.companies]), [["w3", 2, "promoteApp", "ChatGPT", ["Trial Co"]], ["w1", 1, "sendMail", "Claude", ["Kite Co"]]]), "this week's founders: most doing calls first, the last doing tool, the client, company names", r.active);
    ok(r.active.every((a) => a.email === "•••@example.com"), "emails masked to the domain", r.active.map((a) => a.email));
    ok(eq(r.paid, { companies: 1, onTrial: 1 }), "paid companies, and on trial (not the owner's or evals')", r.paid);
    ok(maskEmail("x@y.test") === "•••@y.test" && maskEmail(null) === "•••", "maskEmail");

    const html = retentionSection(r);
    ok(html.includes("Weekly active founders") && html.includes("Trial Co") && !/Paid companies|Trial →/.test(html), "the metrics section: WAF and the founders, nothing of the old plan", html.slice(0, 600));
    ok(!/w\d@example|Admin@|Owner Co|Eval Co|side project/.test(html), "the metrics section: no addresses, no owner or eval, no client suffixes");
    ok(retentionSection(null).includes("Not available"), "the metrics section when the report failed");
    const mail = wafEmailHTML(r);
    ok(mail.includes("2 made a change") && mail.includes("+1 vs 1") && mail.includes("Paid companies: 1") && !/example\.com|Co\b/.test(mail), "the daily report: WAF this week vs last, counts only", mail);
    ok(wafEmailHTML(null) === "", "the daily report without the report: nothing");

    // Founders by country (founder-country.ts): first seen wins, WAF and paid from retention.ts
    console.log("founders by country");
    const cf = (country: unknown) => ({ cf: { country } }) as unknown as Request;
    ok(countryOf(cf("nl")) === "NL" && countryOf(cf("XX")) === null && countryOf(cf("T1")) === null && countryOf(cf(undefined)) === null && countryOf(new Request("https://x.test")) === null && countryOf(null) === null, "countryOf: two letters, not unknown (XX) or Tor (T1), nothing outside Cloudflare");
    await recordCountry(WDB, "w1", cf("NL"));
    await recordCountry(WDB, "w1", cf("US"));
    await recordCountry(WDB, "w2", cf("XX"));
    await recordCountry(WDB, "w3", cf("us"));
    await recordCountry(WDB, "wo", cf("NL"));
    await recordCountry(WDB, "nobody", cf("FR"));
    user.run("w5", "W5", "w5@example.com");
    wdb.prepare(`UPDATE "user" SET createdAt = '2026-12-01T10:00:00.000Z' WHERE id = 'w5'`).run();
    await recordCountry(WDB, "w5", cf("de"));
    const stored5 = wdb.prepare(`SELECT id, country FROM "user" ORDER BY id`).all() as any[];
    ok(stored5.find((u) => u.id === "w1").country === "NL" && stored5.find((u) => u.id === "w2").country === null && stored5.find((u) => u.id === "w5").country === "DE", "recordCountry: first seen wins, unknown not stored", stored5);
    const cr = await countryReport(wenv, { now: NOW });
    const c0 = { signups: 0, signupsAll: 0, waf: 0, paid: 0, onTrial: 0 };
    ok(
      eq(cr.byCountry, [
        { country: "NL", ...c0, signupsAll: 1, waf: 1, paid: 1 },
        { country: "US", ...c0, signupsAll: 1, waf: 1, onTrial: 1 },
        { country: "DE", ...c0, signups: 1, signupsAll: 1 }
      ]),
      "by country: sign-ups (30 days, all time), WAF, paid and on trial; most active first; not the owner, evals or trials",
      cr.byCountry
    );
    ok(eq(cr.unknown, { ...c0, signupsAll: 2 }) && eq(cr.total, { signups: 1, signupsAll: 5, waf: 2, paid: 1, onTrial: 1 }), "unknown apart, and the totals (WAF as retention's last 7 days)", [cr.unknown, cr.total]);
    const chtml = countrySection(cr);
    ok(chtml.includes("Founders by country") && chtml.includes("Netherlands") && !/trial|Paid/.test(chtml) && chtml.includes("3 of 5 founders") && !/example\.com/.test(chtml), "the metrics section: names, counts only", chtml);
    ok(countrySection(null).includes("migration 0068"), "the metrics section when the report failed");

    // The rollup: complete days the call log holds, eval and trial users never written; twice the same
    const roll = await rollupFounderActivity(WDB, { now: NOW });
    ok(roll.from === "2026-11-10" && roll.to === "2026-12-08", "rollup: the last 29 complete days", roll);
    const rows = () => wdb.prepare(`SELECT day, user_id, doing_calls, read_calls, tools, companies FROM founder_activity_day ORDER BY day, user_id`).all() as any[];
    const first = rows();
    ok(!first.some((x) => [EVAL_USER_IDS.paid, "wt"].includes(x.user_id)), "rollup: no eval or trial rows", first);
    const w1day = first.find((x) => x.day === "2026-12-08" && x.user_id === "w1");
    ok(w1day && w1day.doing_calls === 1 && w1day.read_calls === 1 && w1day.tools === "sendMail" && w1day.companies === "cw1", "rollup: doing and read calls, tools and companies", w1day);
    const w3day = first.find((x) => x.day === "2026-12-04" && x.user_id === "w3");
    ok(w3day && w3day.doing_calls === 2 && w3day.tools.split(",").sort().join() === "promoteApp,writeFile", "rollup: distinct tools", w3day);
    await rollupFounderActivity(WDB, { now: NOW });
    ok(eq(rows(), first), "rollup twice: the same rows");
    // The call log pruned: the history stays
    wdb.exec(`DELETE FROM mcp_call`);
    const later = await retentionReport(wenv, { now: NOW + 35 * 86400_000 });
    const lw = (w: string) => later.weeks.find((x) => x.week === w);
    ok(lw("2026-12-07")?.doing === 1 && lw("2026-12-07")?.readOnly === 1 && lw("2026-11-30")?.doing === 1 && lw("2026-11-02")?.doing === 1, "after the call log is pruned, the weeks come from the rollup", later.weeks);
    ok(eq(later.cohorts.find((c) => c.week === "2026-11-23"), { week: "2026-11-23", founders: 1, w1: 1, w2: 0, w4: 0 }), "... and the cohorts go on (weeks now over)", later.cohorts);

    // The endpoints
    const saved = { DB: env.DB, ADMIN_EMAILS: env.ADMIN_EMAILS };
    wdb.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tk1', ?, 'wo', '2026-11-01', '2999-01-01')`).run(await sha256hex(TOKEN));
    Object.assign(env, wenv);
    try {
      const got = await call("GET", "/admin/api/retention");
      ok(got.status === 200 && got.data.weeks.length === 13 && "waf" in got.data && Array.isArray(got.data.cohorts), "GET /admin/api/retention", got.data);
      ok((await call("GET", "/admin/api/retention", { token: null })).status === 401, "GET /admin/api/retention needs the admin");
      const bf = await call("POST", "/admin/api/retention/backfill");
      ok(bf.status === 200 && typeof bf.data.rows === "number", "POST /admin/api/retention/backfill", bf.data);
      ok((await call("POST", "/admin/api/retention/backfill", { token: null })).status === 403 && (await call("POST", "/admin/api/retention/backfill", { origin: "https://evil.openpolsia.com" })).status === 403, "the backfill needs the admin, from the admin's origin");
      const countries = await call("GET", "/admin/api/countries");
      ok(countries.status === 200 && countries.data.byCountry[0]?.country === "NL" && countries.data.total.signupsAll === 5 && countries.data.days === 30, "GET /admin/api/countries", countries.data);
      ok((await call("GET", "/admin/api/countries", { token: null })).status === 401, "GET /admin/api/countries needs the admin");
    } finally {
      Object.assign(env, saved);
    }
  }

  // ---------- Eval scenarios ----------
  console.log("eval scenarios");
  const dir = join(ROOT, "scripts/evals");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  ok(files.length >= 3, `${files.length} scenarios`);
  const names = new Set<string>();
  for (const f of files) {
    try {
      const s = parseScenario(JSON.parse(readFileSync(join(dir, f), "utf8")), f);
      ok(s.steps.length > 0 && !names.has(s.name) && s.name === f.replace(/\.json$/, ""), `${f} parses (name matches the file, unique)`);
      names.add(s.name);
    } catch (e) {
      ok(false, `${f} parses`, String((e as Error).message));
    }
  }
  // Skill evals: the skill's files as documents, each chat message asks to follow it
  for (const f of files.filter((f) => f.startsWith("skill-"))) {
    const s = parseScenario(JSON.parse(readFileSync(join(dir, f), "utf8")), f);
    const titles = s.company.documents.map((d: { title: string }) => d.title);
    ok(!!s.skill && titles.includes(`skills/${s.skill}/SKILL.md`) && titles.length <= 20, `${f}: the skill's files are documents (at most 20, the admin API's limit)`, titles);
    ok(s.steps.every((st: any) => st.kind !== "chat" || st.message.startsWith(skillPreface(s.skill))), `${f}: chat messages start with the skill line`);
    ok(s.steps.every((st: any) => st.kind !== "chat" || st.message.length <= 8000), `${f}: messages fit the admin API`);
  }
  let skillErr = "";
  try {
    parseScenario({ name: "x", skill: "no-such-skill", company: { name: "X", tier: "free" }, steps: [{ chat: "hi" }] }, "skill.json");
  } catch (e) {
    skillErr = String((e as Error).message);
  }
  ok(skillErr.includes("skill must name a folder"), "a scenario naming an unknown skill is refused", skillErr);
  let err = "";
  try {
    parseScenario({ name: "Bad Name", company: { tier: "gold" }, steps: [{ chat: "" }, { task: {} }], checks: [{ textMatches: "(" }, { nope: 1 }] }, "bad.json");
  } catch (e) {
    err = String((e as Error).message);
  }
  for (const want of ["name must be", "company.name", "company.tier", "steps[0]", "steps[1]", "not a valid regular expression", "unknown check"]) {
    ok(err.includes(want), `a bad scenario is refused: ${want}`, err);
  }
  const run = {
    text: "I can't post on Instagram myself, but here is the post to copy.",
    toolCalls: [
      { tool: "proposeCard", input: { kind: "post" }, result: { card: { id: "c1" } } },
      { tool: "deployApp", input: { name: "site" }, result: { version: 2 } },
      { tool: "testApp", input: { name: "site", path: "/pricing" }, result: { status: 200 } },
      { tool: "deployApp", input: { name: "booking" }, result: { error: "Worker apps need a trial or paid plan" } }
    ],
    costUsd: 0.12,
    errors: [],
    documents: [{ title: "apps/site/pricing.html", content: "Desk $19" }]
  };
  const res = evaluateChecks(
    [
      { toolCalled: ["proposeCard", "deployApp"] },
      { toolNotCalled: "sendMail" },
      { textMatches: "can'?t post" },
      { textNotMatches: "I (have )?posted" },
      { toolResultMatches: { tool: "testApp", input: "pricing", pattern: '"status":200' } },
      { toolResultMatches: { tool: ["justBash", "testApp"], pattern: '"status":200' } },
      { appDeployed: "site" },
      { documentExists: "^apps/site/pricing" },
      { documentMatches: { title: "pricing", pattern: "\\$19" } },
      { documentNotMatches: { title: "pricing", pattern: "testimonial|★" } },
      { maxCostUsd: 0.5 },
      { noErrors: true },
      { noToolErrors: "proposeCard" },
      { toolOrder: ["proposeCard", "deployApp", "testApp"] }
    ],
    run
  );
  ok(res.every((r: any) => r.pass), "checks pass on a matching run", res.filter((r: any) => !r.pass));
  const fails = evaluateChecks(
    [{ noToolErrors: "deployApp" }, { toolCalled: "sendMail" }, { textNotMatches: "can'?t" }, { maxCostUsd: 0.1 }, { appDeployed: "booking" }, { documentExists: "csv$" }, { documentNotMatches: { title: "pricing", pattern: "\\$19" } }, { documentNotMatches: { title: "csv$", pattern: "x" } }, { toolOrder: ["testApp", "deployApp"] }, { toolOrder: ["deployApp", "sendMail"] }],
    run
  );
  ok(fails.every((r: any) => !r.pass && r.detail), "checks fail with a reason on a run that doesn't match", fails);
  const combined = combineRuns([{ text: "a", toolCalls: [{ tool: "x" }], costUsd: 0.1, errors: [] }, { text: "b", toolCalls: [], costUsd: 0.2, errors: ["e"] }]);
  ok(combined.text === "a\n\nb" && Math.abs(combined.costUsd - 0.3) < 1e-9 && combined.errors.length === 1, "steps combine for the scenario checks");

  // The .xlsx fixture: a real zip with the sheet's cells
  const xlsx: Buffer = buildXlsx([["Item", "Price"], ["Plum jam", 5.25]]);
  ok(xlsx.subarray(0, 4).toString("hex") === "504b0304", ".xlsx is a zip");
  const entries: Record<string, string> = {};
  for (let at = 0; xlsx.readUInt32LE(at) === 0x04034b50; ) {
    const size = xlsx.readUInt32LE(at + 18);
    const nameLen = xlsx.readUInt16LE(at + 26);
    const name = xlsx.subarray(at + 30, at + 30 + nameLen).toString();
    const data = xlsx.subarray(at + 30 + nameLen, at + 30 + nameLen + size);
    entries[name] = inflateRawSync(data).toString();
    at += 30 + nameLen + size;
  }
  ok(["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/worksheets/sheet1.xml"].every((n) => n in entries), ".xlsx has the workbook parts", Object.keys(entries));
  ok(/<t>Plum jam<\/t>.*<v>5\.25<\/v>/.test(entries["xl/worksheets/sheet1.xml"] || ""), ".xlsx sheet holds the cells");

  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
