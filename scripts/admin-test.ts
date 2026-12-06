// Checks for the admin API (no Cloudflare): node scripts/check.mjs admin
// - admin auth on its endpoints, and the admin-guard rules (Origin, bearer,
//   JSON) for its writes
// - app logs through the admin API
// - eval companies: made for the eval users, deletable only when they are
//   eval companies, and left out of the customers' metrics and daily report
// - sign-ups by source (signup-source.ts): the groups (polsia-related, MCP
//   client, referrer host, direct, unknown), per day, the admin endpoint
// - the eval scenario format of the skill evals: every scenario in
//   scripts/evals parses, bad ones are refused with reasons, the checks,
//   and the .xlsx fixture
// Runs with Node's SQLite standing in for D1.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { handleAdmin } from "../src/admin";
import { adminWriteRefusal } from "../src/admin-guard";
import { windowStats } from "../src/monitor";
import { EVAL_USER_IDS, notEvalCompany } from "../src/evals";
import { signupSources, sourceGroup } from "../src/signup-source";
import { signupSourcesSection } from "../src/pages/admin-metrics";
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
    batch: async (list: any[]) => list.map((s) => s._run())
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
    CREATE TABLE admin_token (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, company_id TEXT);
  `);
  db.exec(readFileSync(join(ROOT, "migrations/0025_admin_runs.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0046_signup_source.sql"), "utf8"));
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
  const env: any = {
    DB,
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "s",
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: () => ({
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
    ["POST", "/admin/api/company/co1/usage/budget"],
    ["POST", "/admin/api/eval/company"],
    ["GET", "/admin/api/eval/companies"],
    ["DELETE", "/admin/api/eval/company/co1"],
    ["GET", "/admin/api/company/co1/apps/site/logs"]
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
  ok(adminWriteRefusal(new Request("https://openpolsia.com/admin/api/eval/company", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }), new URL("https://openpolsia.com/admin/api/eval/company"), env) === null, "a bearer JSON write without Origin goes through the guard");
  ok(doCalls.length === 0, "nothing reached a company before auth", doCalls);

  const logs = await call("GET", "/admin/api/company/acme/apps/site/logs?env=preview&limit=500");
  ok(logs.status === 200 && logs.data.app === "site" && logs.data.env === "preview" && logs.data.limit === "200", "app logs: the app's lines (env and limit passed on, limit capped)", logs.data);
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
  const refuse = await call("DELETE", "/admin/api/eval/company/co1");
  ok(refuse.status === 404 && (main.prepare(`SELECT COUNT(*) AS n FROM "company" WHERE id = 'co1'`).get() as any).n === 1, "DELETE refuses a customer company (and leaves it alone)");
  const del = await call("DELETE", `/admin/api/eval/company/${made.data.id}`);
  ok(del.status === 200 && (main.prepare(`SELECT COUNT(*) AS n FROM "company" WHERE id = ?`).get(made.data.id) as any).n === 0, "DELETE removes an eval company");
  ok((main.prepare(`SELECT deleted_at FROM eval_company WHERE id = ?`).get(made.data.id) as any).deleted_at, "the eval_company row stays (marked deleted)");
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
      { noToolErrors: "proposeCard" }
    ],
    run
  );
  ok(res.every((r: any) => r.pass), "checks pass on a matching run", res.filter((r: any) => !r.pass));
  const fails = evaluateChecks(
    [{ noToolErrors: "deployApp" }, { toolCalled: "sendMail" }, { textNotMatches: "can'?t" }, { maxCostUsd: 0.1 }, { appDeployed: "booking" }, { documentExists: "csv$" }, { documentNotMatches: { title: "pricing", pattern: "\\$19" } }, { documentNotMatches: { title: "csv$", pattern: "x" } }],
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
