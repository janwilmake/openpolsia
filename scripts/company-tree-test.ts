// Checks for a company under another one, per person (company-tree.ts,
// migration 0108): node scripts/check.mjs company-tree. The real worker
// (src/worker.ts) with D1 on Node's SQLite, and a fake company DO that runs
// the real company tools (updateCompany) on a fake company (app-fakes.ts).
// Covered: the tree's order and depth (A to Z per level, a lost parent or a
// loop at the top, never deeper than 3); set, clear and move (a subtree
// moves with it); the depth limit counting the moved company's own
// subtree; loops and under itself refused; a parent the user isn't in
// refused; per person (another member's dashboard, page and listCompanies
// don't show it, and their own placement doesn't change it; a handover
// doesn't pass it on); lost access, a deleted parent or child: the child at
// the top; over MCP: updateCompany parent (any member, for themselves; not
// in the company's activity, masked in the log), createCompany parent
// (checked before the company is made), listCompanies under; the company
// page without an "Under" form; /dashboard's markup at depths 0 to 3;
// before migration 0108 nothing breaks. Also /dashboard's social accounts
// per company (overview.ts, account-pages.ts): one read for all companies,
// only those the viewer is in, each to its profile (new tab), escaped,
// never a token; none: nothing. And its numbers (overview-numbers.ts):
// visitors with a trend, sign-ups, revenue, cost and phone numbers, one
// read per kind, each only past its threshold, this UTC month only, money
// for the owner only. And its MCP calls a day this week (a sparkline): the
// company each call named, the UTC day boundaries, a link's use not
// counted, hidden when the week holds none, seen by everyone in the company.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { MAX_NESTING, effectiveParents, forgetCompanyParents, parentChoices, placementProblem, setCompanyParent, treeOrder } from "../src/platform/company-tree";
import { accountOverview } from "../src/platform/overview";
import { MCP_DAYS, MIN_COST_MICROS, MIN_SIGNUPS, MIN_TREND_VISITORS, MIN_VISITORS, NOT_TOOL_CALLS, companyExtras, lastDays, mcpShown, monthOf, trafficShown } from "../src/platform/overview-numbers";
import { sparkHtml } from "../src/platform/pages/account-pages";
import { formatPhone } from "../src/capabilities/phone/phone-format";
import { toolRole } from "../src/platform/tool-roles";
import { isAuditedCall } from "../src/mcp/mcp-tool-meta";
import { EU_MARK_TEXT } from "../src/platform/pages/eu-mark";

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
    _exec: () => {
      const r = db.prepare(q).run(...args);
      return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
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
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', stripe_customer_id TEXT, stripe_subscription_id TEXT,
    subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT, trial_ends_at TEXT);
`);
for (const m of [
  "0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref", "0051_onboarding",
  "0044_routine_triggers", "0027_stripe_connect", "0065_domain_sales", "0055_wallet", "0070_company_identity", "0105_session_sign_in",
  "0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0146_app_user_domains",
  "0093_domain_import", "0096_company_repo", "0106_company_app", "0107_dashboard_links", "0072_members", "0085_company_audit", "0108_company_parent",
  "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team",
  "0028_stripe_revenue", "0035_stripe_fee_refunded", "0073_client_name", "0080_phone", "0081_ads", "0083_ads_balance", "0089_ads_risk", "0090_ads_landing_notice", "0099_domain_payment_payer", "0110_domain_hostnames", "0112_company_traffic", "0113_mcp_call_company"
]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
for (const [id, email, name] of [
  ["u1", "ada@example.com", "Ada"],
  ["u2", "bob@example.com", "Bob"],
  ["u3", "carol@example.com", "Carol"]
]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, nowIso, nowIso);
}
// Each company's slug and back: the dashboard links by the slug (company-path.ts)
const SLUG: Record<string, string> = {};
const ID: Record<string, string> = {};
const company = (id: string, owner: string, name: string, slug: string) =>
  ((SLUG[id] = slug), (ID[slug] = id)) &&
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`).run(id, owner, name, slug, nowIso);
const member = (companyId: string, userId: string, role = "member") => main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`).run(companyId, userId, role, nowIso);
// Ada's agency and her clients; a chain for the depth limit; Bob's own
// company; Carol's (Ada isn't in it)
company("a1", "u1", "Agency <b>", "agency");
company("k1", "u1", "Client One", "client-one");
company("k2", "u1", "client two", "client-two");
company("k3", "u1", "Client Three", "client-three");
company("k4", "u1", "Client Four", "client-four");
company("k5", "u1", "Zeta", "zeta");
company("b1", "u2", "Bob Co", "bob-co");
company("x1", "u3", "Carol Co", "carol-co");
// Bob: a member of the agency, an admin of Client One
member("a1", "u2");
member("k1", "u2", "admin");

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}
function connect(userId: string): string {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`).run(grant, userId, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  main.prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`).run(hash, grant, ORIGIN + "/mcp", Date.now() + 3600_000, Date.now());
  return token;
}

// ---------- A fake company DO: the real company tools ----------

const fakes: Record<string, ReturnType<typeof fakeCompany>> = {};
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpCall: async (caller: McpCaller, name: string, args: unknown) => {
      const row = q(`SELECT slug, name FROM "company" WHERE id = ?`, id)[0] || { slug: "x", name: "X" };
      const co = (fakes[id] ||= fakeCompany({ companyId: id }));
      return mcpRunTool(mcpContext({ sql: co.sql, db: DB, apps: co.apps, companyId: id, companySlug: row.slug, companyName: row.name, paid: true, mailDryRun: true } as any, caller), name, args);
    },
    mcpAccountNote: async () => {},
    secretsCard: async () => ({ secrets: [], owner: true, accountOn: false, shared: false }),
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

let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any }> {
  main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'mcp_min:%'`).run();
  const res = await call("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } })
  });
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  return { isError: !!r.result.isError, data: JSON.parse(r.result.content[0].text) };
}

const parentOf = (userId: string, companyId: string) => q(`SELECT parent_id FROM company_parent WHERE user_id = ? AND company_id = ?`, userId, companyId)[0]?.parent_id ?? null;
/** The user's dashboard as [id, depth], in its order */
const tree = async (userId: string) => (await accountOverview(DB, userId)).map((c) => [c.id, c.depth] as [string, number]);
const sameTree = async (userId: string, want: [string, number][]) => {
  const got = await tree(userId);
  assert.equal(JSON.stringify(got), JSON.stringify(want));
};
const reset = () => main.prepare(`DELETE FROM company_parent`).run();

// ---------- The tree itself ----------

await test("treeOrder: each company followed by its children A to Z, with its depth; a lost parent or a loop at the top; never deeper than 3", () => {
  const list = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({ id }));
  const p = new Map([["c", "a"], ["b", "a"], ["d", "c"], ["e", "d"], ["f", "e"]]);
  assert.deepEqual(treeOrder(list, p).map((x) => `${x.item.id}${x.depth}`), ["a0", "b1", "c1", "d2", "e3", "f3", "g0"]);
  // A parent not in the list (left, deleted): the child at the top, its subtree with it
  assert.deepEqual(treeOrder(list.filter((c) => c.id !== "a"), p).map((x) => `${x.item.id}${x.depth}`), ["b0", "c0", "d1", "e2", "f3", "g0"]);
  // A loop (never written): each shown once, at the top
  assert.deepEqual(treeOrder([{ id: "x" }, { id: "y" }], new Map([["x", "y"], ["y", "x"]])).map((x) => `${x.item.id}${x.depth}`), ["x0", "y1"]);
  assert.equal(MAX_NESTING, 3);
});

await test("placementProblem: under itself, a loop, and the depth counting the moved company's own subtree", () => {
  const p = new Map([["b", "a"], ["c", "b"], ["y", "x"]]);
  assert.equal(placementProblem(p, "a", "a")?.code, "self");
  assert.equal(placementProblem(p, "a", "c")?.code, "loop");
  assert.equal(placementProblem(p, "d", "c"), null, "c is at level 2: d at 3");
  assert.equal(placementProblem(new Map([...p, ["d", "c"]]), "e", "d")?.code, "depth", "level 4");
  assert.equal(placementProblem(p, "x", "c")?.code, "depth", "x has a child: it would be at 4");
  assert.equal(placementProblem(p, "x", "b"), null, "x at 2, its child at 3");
  assert.equal(placementProblem(p, null, "c"), null, "a new company under level 2");
  assert.match(placementProblem(p, "x", "c")!.error, /at most 3 levels .*counting the level under this company/);
});

// ---------- Set, clear, move ----------

await test("set, clear and move (by id or slug); moving a parent moves its subtree", async () => {
  reset();
  assert.deepEqual(await setCompanyParent(DB, "u1", "k1", "agency"), { ok: true, parent: { id: "a1", name: "Agency <b>", slug: "agency" } });
  assert.equal(parentOf("u1", "k1"), "a1");
  assert.ok("ok" in (await setCompanyParent(DB, "u1", "k3", "k1")));
  await sameTree("u1", [["a1", 0], ["k1", 1], ["k3", 2], ["k4", 0], ["k2", 0], ["k5", 0]]);
  // Move Client One (with Client Three under it) under client two
  assert.ok("ok" in (await setCompanyParent(DB, "u1", "k1", " client-two ")));
  await sameTree("u1", [["a1", 0], ["k4", 0], ["k2", 0], ["k1", 1], ["k3", 2], ["k5", 0]]);
  // Clear: "" and null, back to the top
  assert.deepEqual(await setCompanyParent(DB, "u1", "k1", ""), { ok: true, parent: null });
  assert.equal(parentOf("u1", "k1"), null);
  assert.ok("ok" in (await setCompanyParent(DB, "u1", "k3", null)));
  await sameTree("u1", [["a1", 0], ["k4", 0], ["k1", 0], ["k3", 0], ["k2", 0], ["k5", 0]]);
});

await test("the depth limit: 3 levels below the top; deeper refused, also by the moved company's own subtree", async () => {
  reset();
  for (const [c, p] of [["k1", "a1"], ["k2", "k1"], ["k3", "k2"]]) assert.ok("ok" in (await setCompanyParent(DB, "u1", c, p)), c);
  await sameTree("u1", [["a1", 0], ["k1", 1], ["k2", 2], ["k3", 3], ["k4", 0], ["k5", 0]]);
  const deep = await setCompanyParent(DB, "u1", "k4", "k3");
  assert.ok("error" in deep && deep.code === "depth", JSON.stringify(deep));
  // k5 with k4 under it can go at level 2 (k4 at 3) but not at level 3
  assert.ok("ok" in (await setCompanyParent(DB, "u1", "k4", "k5")));
  const sub = await setCompanyParent(DB, "u1", "k5", "k2");
  assert.ok("error" in sub && sub.code === "depth" && /counting the level under this company/.test(sub.error));
  assert.ok("ok" in (await setCompanyParent(DB, "u1", "k5", "k1")));
  await sameTree("u1", [["a1", 0], ["k1", 1], ["k2", 2], ["k3", 3], ["k5", 2], ["k4", 3]]);
  assert.equal(parentOf("u1", "k4"), "k5");
});

await test("loops and under itself refused; nothing saved", async () => {
  reset();
  await setCompanyParent(DB, "u1", "k1", "a1");
  await setCompanyParent(DB, "u1", "k2", "k1");
  const loop = await setCompanyParent(DB, "u1", "a1", "k2");
  assert.ok("error" in loop && loop.code === "loop", JSON.stringify(loop));
  const self = await setCompanyParent(DB, "u1", "a1", "agency");
  assert.ok("error" in self && self.code === "self");
  assert.equal(parentOf("u1", "a1"), null);
});

await test("a parent the user isn't in is refused (by id or slug); a company that isn't theirs too", async () => {
  reset();
  for (const ref of ["x1", "carol-co", "nope", "x".repeat(300)]) {
    const r = await setCompanyParent(DB, "u1", "k1", ref);
    assert.ok("error" in r && r.code === "parent", ref);
  }
  const notMine = await setCompanyParent(DB, "u1", "x1", "a1");
  assert.ok("error" in notMine && notMine.code === "company");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_parent`)[0].n, 0);
});

// ---------- Per person ----------

await test("per person: another member doesn't see the structure, and their own doesn't change it", async () => {
  reset();
  await setCompanyParent(DB, "u1", "k1", "a1");
  // Bob is in a1 and k1: both at the top on his dashboard
  await sameTree("u2", [["a1", 0], ["b1", 0], ["k1", 0]]);
  // His own, the other way round: allowed (his map is empty), Ada's unchanged
  assert.ok("ok" in (await setCompanyParent(DB, "u2", "a1", "k1")));
  await sameTree("u2", [["b1", 0], ["k1", 0], ["a1", 1]]);
  assert.deepEqual((await tree("u1")).slice(0, 2), [["a1", 0], ["k1", 1]]);
  assert.equal(parentOf("u1", "a1"), null);
  // The page's choices are each person's own
  assert.equal((await parentChoices(DB, "u2", "a1")).parentId, "k1");
  assert.equal((await parentChoices(DB, "u1", "a1")).parentId, null);
  // Its own subtree isn't offered (a loop): k1 is under a1 for Ada
  assert.ok(!(await parentChoices(DB, "u1", "a1")).options.some((o) => o.id === "k1" || o.id === "a1"));
  assert.ok((await parentChoices(DB, "u2", "k1")).options.every((o) => o.id === "b1"), "Bob: only b1 (a1 is under k1 for him)");
});

await test("lost access: the child shows at the top (the row stays); a deleted parent or child: at the top, and forgetCompanyParents drops their rows", async () => {
  reset();
  assert.ok("ok" in (await setCompanyParent(DB, "u2", "b1", "a1")));
  await sameTree("u2", [["a1", 0], ["b1", 1], ["k1", 0]]);
  main.prepare(`DELETE FROM company_member WHERE company_id = 'a1' AND user_id = 'u2'`).run();
  await sameTree("u2", [["b1", 0], ["k1", 0]]);
  assert.equal(parentOf("u2", "b1"), "a1", "not deleted eagerly");
  assert.ok(!(await parentChoices(DB, "u2", "b1")).options.some((o) => o.id === "a1"));
  assert.equal((await parentChoices(DB, "u2", "b1")).parentId, null);
  member("a1", "u2");
  // A deleted parent (its row gone before its placements, as a cut-off run)
  company("t1", "u1", "Temp", "temp");
  await setCompanyParent(DB, "u1", "k4", "t1");
  await setCompanyParent(DB, "u1", "t1", "a1");
  main.prepare(`DELETE FROM "company" WHERE id = 't1'`).run();
  assert.deepEqual((await tree("u1")).find(([id]) => id === "k4"), ["k4", 0]);
  await forgetCompanyParents(DB, "t1");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_parent WHERE company_id = 't1' OR parent_id = 't1'`)[0].n, 0);
});

await test("a handover doesn't pass the old owner's placement on; the old owner (now an admin) keeps theirs", async () => {
  reset();
  company("h1", "u1", "Handed", "handed");
  await setCompanyParent(DB, "u1", "h1", "a1");
  // What a handover does to the rows (handover.ts handOverAny): Carol owns it, Ada an admin
  main.prepare(`UPDATE "company" SET user_id = 'u3' WHERE id = 'h1'`).run();
  member("h1", "u1", "admin");
  await sameTree("u3", [["x1", 0], ["h1", 0]]);
  assert.deepEqual((await tree("u1")).slice(0, 2), [["a1", 0], ["h1", 1]]);
});

// ---------- Over MCP ----------

const ada = connect("u1");
const bob = connect("u2");

await test("MCP updateCompany parent: set, move, clear for the caller only; refusals as errors; any member may; not in the activity, masked in the log", async () => {
  reset();
  const set = await tool(ada, "updateCompany", { company: "client-one", parent: "agency" });
  assert.equal(set.isError, false, JSON.stringify(set.data));
  assert.equal(set.data.parent.slug, "agency");
  assert.match(set.data.parentNote, /only you see this/);
  assert.equal(parentOf("u1", "k1"), "a1");
  // Moved under another, then to the top with null
  assert.equal((await tool(ada, "updateCompany", { company: "k1", parent: "k2" })).data.parent.id, "k2");
  const top = await tool(ada, "updateCompany", { company: "k1", parent: null });
  assert.equal(top.data.parent, null);
  assert.equal(parentOf("u1", "k1"), null);
  // Refused: a company Ada isn't in, a loop, under itself
  assert.match((await tool(ada, "updateCompany", { company: "k1", parent: "carol-co" })).data.error, /not one of your companies/);
  await tool(ada, "updateCompany", { company: "k1", parent: "a1" });
  const loop = await tool(ada, "updateCompany", { company: "a1", parent: "k1" });
  assert.ok(loop.isError && /loop/.test(loop.data.error));
  assert.match((await tool(ada, "updateCompany", { company: "a1", parent: "a1" })).data.error, /under itself/);
  // With a name change: the parent checked first (nothing changes when refused)
  const both = await tool(ada, "updateCompany", { company: "k1", parent: "carol-co", description: "Never saved" });
  assert.ok(both.isError);
  assert.equal(q(`SELECT description FROM "company" WHERE id = 'k1'`)[0].description, null);
  const ok = await tool(ada, "updateCompany", { company: "k1", parent: "k2", description: "Clients' shop" });
  assert.equal(ok.isError, false, JSON.stringify(ok.data));
  assert.equal(ok.data.parent.id, "k2");
  assert.equal(q(`SELECT description FROM "company" WHERE id = 'k1'`)[0].description, "Clients' shop");
  // Bob, a member (not an admin) of the agency: his own placement only
  assert.equal(toolRole("updateCompany", { parent: "x" }), "member");
  assert.equal(toolRole("updateCompany", { parent: "x", name: "y" }), "admin");
  const bobs = await tool(bob, "updateCompany", { company: "agency", parent: "bob-co" });
  assert.equal(bobs.isError, false, JSON.stringify(bobs.data));
  assert.equal(parentOf("u2", "a1"), "b1");
  assert.equal(parentOf("u1", "a1"), null, "Ada's unchanged");
  assert.match((await tool(bob, "updateCompany", { company: "agency", parent: "bob-co", name: "Renamed" })).data.error, /admin|owner/i);
  // The company's activity never holds anyone's placement; the call log masks it
  assert.equal(isAuditedCall("updateCompany", { company: "a1", parent: "b1" }), false);
  // (only calls that change something else too: the parent masked)
  const audited = q(`SELECT detail FROM company_audit WHERE action = 'updateCompany'`).map((r) => JSON.parse(r.detail));
  assert.ok(audited.length === 3 && audited.every((d) => d.parent === "***" && Object.keys(d).some((k) => k !== "parent" && k !== "company")), JSON.stringify(audited));
  const logged = q(`SELECT args FROM mcp_call WHERE tool = 'updateCompany'`).map((r) => r.args);
  assert.ok(logged.length > 0 && logged.every((a) => !/bob-co|carol-co|"k2"/.test(a) && /"parent":"\*\*\*"/.test(a)), logged.join("\n"));
});

/** listCompanies' nested tree as the dashboard's [id, depth] rows */
const flat = (list: any[], depth = 0): [string, number][] => list.flatMap((c) => [[c.id, depth] as [string, number], ...flat(c.companies ?? [], depth + 1)]);
await test("MCP listCompanies: the dashboard's tree, nested (under: the parent's slug), for the caller only", async () => {
  reset();
  await setCompanyParent(DB, "u1", "k1", "a1");
  await setCompanyParent(DB, "u1", "k3", "k1");
  const ada1 = (await tool(ada, "listCompanies")).data.companies;
  assert.deepEqual(flat(ada1), await tree("u1"), "the same tree and order as /dashboard");
  const agency = ada1.find((c: any) => c.slug === "agency");
  assert.equal(agency.under, undefined);
  assert.equal(agency.companies[0].slug, "client-one");
  assert.equal(agency.companies[0].under, "agency");
  assert.equal(agency.companies[0].companies[0].slug, "client-three");
  assert.ok(!ada1.some((c: any) => c.slug === "client-one"), "not at the top too");
  // Before migration 0134 (this database has none): no context, nothing breaks
  assert.deepEqual(Object.keys(agency.momentum ?? {}).sort(), ["engine", "founderAndTeam", "week"]);
  const bob1 = (await tool(bob, "listCompanies")).data.companies;
  assert.equal(bob1.find((c: any) => c.slug === "client-one").under, undefined);
  assert.deepEqual(flat(bob1), await tree("u2"));
});

await test("MCP createCompany parent: the new company under the agency at once; checked before anything is made", async () => {
  reset();
  const count = () => q(`SELECT COUNT(*) AS n FROM "company" WHERE user_id = 'u1'`)[0].n;
  const before = count();
  const made = await tool(ada, "createCompany", { method: "idea", text: "A bakery for a client", parent: "agency" });
  assert.equal(made.isError, false, JSON.stringify(made.data));
  assert.equal(made.data.parent.slug, "agency");
  const id = made.data.company.id;
  assert.equal(parentOf("u1", id), "a1");
  assert.equal(count(), before + 1);
  assert.deepEqual((await tree("u1")).find(([c]) => c === id), [id, 1]);
  // Refused, nothing made: a parent that isn't Ada's, one at level 3
  assert.match((await tool(ada, "createCompany", { method: "idea", text: "x", parent: "carol-co" })).data.error, /not one of your companies/);
  for (const [c, p] of [["k1", "a1"], ["k2", "k1"], ["k3", "k2"]]) await setCompanyParent(DB, "u1", c, p);
  const deep = await tool(ada, "createCompany", { method: "idea", text: "x", parent: "client-three" });
  assert.ok(deep.isError && /at most 3 levels/.test(deep.data.error), JSON.stringify(deep.data));
  assert.equal(count(), before + 1);
  // Without parent: as before, at the top
  const plain = await tool(ada, "createCompany", { method: "idea", text: "Plain" });
  assert.equal(plain.data.parent, undefined);
  assert.equal(parentOf("u1", plain.data.company.id), null);
  for (const c of [id, plain.data.company.id]) main.prepare(`DELETE FROM "company" WHERE id = ?`).run(c);
});

// ---------- The company page: no "Under" form ----------

const adaCookie = await sessionCookie("u1");
const bobCookie = await sessionCookie("u2");
const post = (path: string, body: string, headers: Record<string, string>) => call(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body });

await test("the company page has no Under select, and no route takes a placement from a form", async () => {
  await setCompanyParent(DB, "u1", "k1", "a1");
  const page = await (await call("/dashboard/client-one", { headers: { cookie: adaCookie } })).text();
  assert.ok(!page.includes('class="under"') && !page.includes("/parent"));
  await post("/api/company/k1/parent", "parent=", { cookie: adaCookie, "sec-fetch-site": "same-origin" });
  assert.equal((await parentChoices(DB, "u1", "k1")).parentId, "a1", "the old form route is gone");
  await setCompanyParent(DB, "u1", "k1", "");
});

// ---------- /dashboard ----------

await test("/dashboard: children right under their parent, indented a step per level (d1 to d3), A to Z within each level; another member's shows none of it", async () => {
  reset();
  for (const [c, p] of [["k3", "a1"], ["k1", "a1"], ["k2", "k1"], ["k4", "k2"]]) assert.ok("ok" in (await setCompanyParent(DB, "u1", c, p)), c);
  const html = await (await call("/dashboard", { headers: { cookie: adaCookie } })).text();
  const rows = [...html.matchAll(/<li(?: class="(d\d)")?>(?:<button type="button" class="tg".*?<\/button>)?<span class="co"><a class="name" href="\/dashboard\/([^"]+)">/g)].map((m) => `${ID[m[2]] ?? m[2]}:${m[1] || "d0"}`);
  assert.deepEqual(rows, ["a1:d0", "k1:d1", "k2:d2", "k4:d3", "k3:d1", "h1:d0", "k5:d0"]);
  assert.ok(/\.rows\.cos li\.d1\{margin-left:20px/.test(html) && /@media \(max-width:640px\)\{[\s\S]*\.rows\.cos li\.d1\{margin-left:12px\}/.test(html), "the indent shrinks on a phone");
  const bobs = await (await call("/dashboard", { headers: { cookie: bobCookie } })).text();
  assert.ok(!/<li class="d\d">/.test(bobs));
  // The arrow: only on a company with others under it, with how many at every level
  const arrows = (page: string) => [...page.matchAll(/ data-id="([^"]+)" data-n="(\d+)"/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(arrows(html), ["a1:4", "k1:2", "k2:1"]);
  assert.match(html, /data-me="u1"/, "closed ones are kept per account");
  assert.deepEqual(arrows(bobs), []);
  // Bob's parent of b1 goes out of his sight: b1 at the top, no arrow anywhere
  const bobsPage = async () => (await call("/dashboard", { headers: { cookie: bobCookie } })).text();
  assert.ok("ok" in (await setCompanyParent(DB, "u2", "b1", "a1")));
  assert.deepEqual(arrows(await bobsPage()), ["a1:1"]);
  main.prepare(`DELETE FROM company_member WHERE company_id = 'a1' AND user_id = 'u2'`).run();
  const without = await bobsPage();
  assert.ok(without.includes('href="/dashboard/bob-co"') && !/<li class="d\d">/.test(without));
  assert.deepEqual(arrows(without), []);
  member("a1", "u2");
});

// ---------- /dashboard: social accounts ----------

await test("/dashboard: each company's social accounts (logo and handle, to the profile, new tab), in one read, only companies the viewer is in; none: nothing; never a token", async () => {
  const social = (company: string, network: string, account: string, handle: string | null, name: string | null, extra: { pds?: string; error?: string } = {}) =>
    main
      .prepare(`INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, pds, last_error, connected_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(company, network, account, handle, name, "v1.SEALED-TOKEN", extra.pds ?? null, extra.error ?? null, nowIso, nowIso);
  // The calls above (their sparkline): not this test's
  main.exec(`DELETE FROM mcp_call`);
  social("a1", "x", "1001", "agency_hq", "Agency");
  social("a1", "linkedin", "AbC-1", null, "Ada <b>Founder</b>");
  social("a1", "bluesky", "did:plc:abcdefghijklmnopqrstuvwx", "agency.bsky.social", null, { error: "reconnect", pds: "https://pds.example.com" });
  social("a1", "mastodon", "109", "agency@mastodon.social", null, { pds: "https://mastodon.social" });
  social("a1", "facebook", "200000000000001", null, "Agency Page");
  social("x1", "x", "2002", "carol_co", null);
  try {
    // One read of the accounts for every company listed
    let reads = 0;
    const counted = { ...DB, prepare: (sql: string) => ((reads += /FROM social_account/.test(sql) ? 1 : 0), DB.prepare(sql)) } as D1Database;
    const list = await accountOverview(counted, "u1");
    assert.equal(reads, 1);
    assert.deepEqual(
      list.find((c) => c.id === "a1")?.socials?.map((s) => s.text),
      ["@agency_hq", "Ada <b>Founder</b>", "@agency.bsky.social", "@agency@mastodon.social", "Agency Page"]
    );
    assert.ok(!JSON.stringify(list).includes("SEALED"), "no token read");
    const html = await (await call("/dashboard", { headers: { cookie: adaCookie } })).text();
    const row = (id: string) => {
      const at = html.indexOf(`<a class="name" href="/dashboard/${SLUG[id]}">`);
      return at < 0 ? "" : html.slice(at, html.indexOf("</li>", at));
    };
    const a1 = row("a1");
    assert.match(a1, /<span class="soc"><a href="https:\/\/x\.com\/agency_hq" target="_blank" rel="noopener" title="X"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="[^"]+"\/><\/svg>@agency_hq<\/a>/);
    assert.ok(a1.includes(`<span title="LinkedIn"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="`), "a LinkedIn member: no profile address, no link");
    assert.ok(a1.includes(">Ada &lt;b&gt;Founder&lt;/b&gt;</span>") && !html.includes("Ada <b>Founder"), "the network's name escaped");
    assert.ok(a1.includes(`<a class="dim" href="https://bsky.app/profile/agency.bsky.social" target="_blank" rel="noopener" title="Bluesky: connect again">`), "to connect again: dim");
    assert.ok(a1.includes(`href="https://mastodon.social/@agency" target="_blank" rel="noopener" title="Mastodon">`));
    assert.ok(a1.includes(`href="https://www.facebook.com/200000000000001" target="_blank" rel="noopener" title="Facebook">`));
    assert.ok(row("k5") !== "" && !row("k5").includes('class="soc"'), "none connected: nothing");
    assert.ok(!html.includes("carol_co"), "a company the viewer isn't in");
    assert.ok(!html.includes("SEALED"), "never a token");
    // A member sees the company's accounts; not those of a company they aren't in
    const bobs = await (await call("/dashboard", { headers: { cookie: bobCookie } })).text();
    assert.ok(bobs.includes("@agency_hq") && !bobs.includes("carol_co"));
  } finally {
    main.exec(`DELETE FROM social_account`);
  }
});

// ---------- /dashboard: traffic, phones, revenue, cost ----------

const traffic = (company: string, day: string, visitors: number, signups = 0) =>
  main.prepare(`INSERT INTO company_traffic_day (company_id, day, visitors, signups, updated_at) VALUES (?, ?, ?, ?, ?)`).run(company, day, visitors, signups, nowIso);
const charge = (id: string, company: string, at: string, captured: number, refunded = 0, mode = "live", currency = "eur") =>
  main
    .prepare(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, refunded, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, company, mode, currency, captured, refunded, at, at);
let ledgerRef = 0;
const spend = (user: string, company: string, kind: string, micros: number, at: string) =>
  main
    .prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(user, kind, -micros, company, `t${++ledgerRef}`, at);
const phone = (sid: string, company: string, number: string, country: string, released: string | null = null) =>
  main
    .prepare(
      `INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, released_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'local', 'site', 1000000, ?, ?, ?, ?)`
    )
    .run(sid, company, number, country, nowIso, released, nowIso, nowIso);
const domainPaid = (id: string, company: string, kind: string, cents: number, at: string, pi = `pi_${id}`) => {
  main
    .prepare(
      `INSERT OR IGNORE INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at)
       VALUES (?, ?, ?, 'u1', 1, 'active', 1000, 1000, 1100, '{}', ?, ?, ?)`
    )
    .run(`dr_${company}`, `${company}.com`, company, at, at, at);
  main
    .prepare(`INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, payment_intent_id, user_id, created_at) VALUES (?, ?, ?, 'succeeded', ?, ?, 'u1', ?)`)
    .run(id, `dr_${company}`, kind, cents, pi, at);
};
const campaign = (id: string, company: string, chargedMicros: number, launched: string, closed: string | null = null) =>
  main
    .prepare(
      `INSERT INTO ad_campaign (id, company_id, user_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, funding, charged_micros, launched_at, closed_at, created_at, updated_at)
       VALUES (?, ?, 'u1', 'google', 'C', 'active', '{}', 'h', 1000, 100000, 1000, 'balance', ?, ?, ?, ?, ?)`
    )
    .run(id, company, chargedMicros, launched, closed, launched, launched);
const monthEnd = (campaignId: string, period: string, chargedMicros: number, hasNumbers = 1) =>
  main
    .prepare(`INSERT INTO ad_campaign_period (campaign_id, period, billable_micros, charged_micros, has_numbers) VALUES (?, ?, 0, ?, ?)`)
    .run(campaignId, period, chargedMicros, hasNumbers);
const mcpRow = (company: string, at: string, toolName = "listApps", ok = 1) =>
  main.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, 'g_t', 'Claude', ?, '{}', ?, 5)`).run(at, company, toolName, ok);
const clearNumbers = () =>
  main.exec(`DELETE FROM mcp_call; DELETE FROM company_traffic_day; DELETE FROM stripe_charge; DELETE FROM wallet_ledger; DELETE FROM phone_number; DELETE FROM domain_payment; DELETE FROM domain_registration; DELETE FROM ad_campaign; DELETE FROM ad_campaign_period;`);

await test("monthOf: the UTC calendar month; the same days of last month end on today's day, or last month's last day", () => {
  const m = monthOf(Date.parse("2026-03-15T12:00:00Z"));
  assert.deepEqual(m, { from: "2026-03-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z", month: "2026-03", today: "2026-03-15", prevFrom: "2026-02-01", prevTo: "2026-02-15" });
  assert.equal(monthOf(Date.parse("2026-03-31T23:59:59Z")).prevTo, "2026-02-28", "a shorter last month: its last day");
  assert.equal(monthOf(Date.parse("2026-01-01T00:00:00Z")).prevFrom, "2025-12-01", "January: last December");
  assert.equal(monthOf(Date.parse("2026-02-28T23:59:59.999Z")).month, "2026-02");
});

await test("trafficShown: each number only past its threshold; a trend only with enough visitors in both periods and a change of 10% or more", () => {
  assert.deepEqual(trafficShown(MIN_VISITORS - 1, 0, 0), {}, "a few visitors, no sign-ups: nothing");
  assert.deepEqual(trafficShown(MIN_VISITORS, 0, 0), { visitors: MIN_VISITORS });
  assert.deepEqual(trafficShown(3, MIN_SIGNUPS, 0), { signups: MIN_SIGNUPS }, "a sign-up shows without the visitors");
  assert.deepEqual(trafficShown(30, 0, MIN_TREND_VISITORS - 1), { visitors: 30 }, "too few last month: no trend");
  assert.deepEqual(trafficShown(22, 0, 20), { visitors: 22, trend: "up" }, "+10%: up");
  assert.deepEqual(trafficShown(21, 0, 20), { visitors: 21 }, "+5%: no trend");
  assert.deepEqual(trafficShown(27, 0, 30), { visitors: 27, trend: "down" }, "-10%: down");
});

await test("formatPhone: E.164 in the country's groups; else in groups from the end; not E.164: as stored", () => {
  assert.equal(formatPhone("+31201234567", "NL"), "+31 20 123 4567");
  assert.equal(formatPhone("+31612345678", "NL"), "+31 6 1234 5678");
  assert.equal(formatPhone("+31582345678", "NL"), "+31 58 234 5678");
  assert.equal(formatPhone("+31341234567", "NL"), "+31 341 234 567");
  assert.equal(formatPhone("+14155550123", "US"), "+1 415 555 0123");
  assert.equal(formatPhone("+442079460000", "GB"), "+44 20 7946 0000");
  assert.equal(formatPhone("+447700900123", "GB"), "+44 7700 900123");
  assert.equal(formatPhone("+4915112345678", "DE"), "+49 151 1234 5678");
  assert.equal(formatPhone("+3225551234", null), "+32 2 555 1234", "no country: the calling code from the number");
  assert.equal(formatPhone("020 123 4567", "NL"), "020 123 4567");
});

await test("company numbers: this month only (UTC), one read per kind for all companies; zero, noise and nothing: not there", async () => {
  clearNumbers();
  const now = Date.parse("2026-03-15T12:00:00Z");
  try {
    // Visitors and sign-ups. k1: 25 this month (the 1st and today), 20 on the same days of last month (+25%: up), last month after the 15th and its last day not counted
    traffic("k1", "2026-02-01", 12);
    traffic("k1", "2026-02-15", 8);
    traffic("k1", "2026-02-16", 500);
    traffic("k1", "2026-02-28", 500, 9);
    traffic("k1", "2026-03-01", 10);
    traffic("k1", "2026-03-15", 15);
    traffic("k2", "2026-03-02", MIN_VISITORS - 1, 1); // too few visitors; one sign-up
    traffic("k3", "2026-03-03", 30); // +7% on last month: no trend
    traffic("k3", "2026-02-03", 28);
    traffic("x1", "2026-03-03", 999, 5); // Carol's
    // Revenue: k1 €40 (€50 less a €10 refund) on the 1st at midnight; the last second of February, test mode and another currency's full refund not
    charge("ch_feb", "k1", "2026-02-28T23:59:59.999Z", 7000);
    charge("ch_mar", "k1", "2026-03-01T00:00:00.000Z", 5000, 1000);
    charge("ch_test", "k1", "2026-03-05T00:00:00.000Z", 9000, 0, "test");
    charge("ch_usd", "k1", "2026-03-05T00:00:00.000Z", 3000, 3000, "live", "usd");
    charge("ch_k2", "k2", "2026-03-05T00:00:00.000Z", 2500, 2500); // all refunded
    charge("ch_x1", "x1", "2026-03-05T00:00:00.000Z", 100000);
    // Cost of k1: wallet (apps $1.50, phone $2.00), a domain by card ($11 less a $1 refund), ads ($30 now less $5 at February's end); February's not
    spend("u1", "k1", "spend", 1_500_000, "2026-03-01T00:00:00.000Z");
    spend("u1", "k1", "phone", 2_000_000, "2026-03-10T00:00:00.000Z");
    spend("u1", "k1", "spend", 9_000_000, "2026-02-28T23:59:59.999Z");
    spend("u1", "k1", "topup", -50_000_000, "2026-03-10T00:00:00.000Z"); // a top-up isn't a cost
    domainPaid("dp1", "k1", "purchase", 1100, "2026-03-02T00:00:00.000Z");
    domainPaid("dp2", "k1", "refund", 100, "2026-03-03T00:00:00.000Z", "pi_dp1");
    domainPaid("dp3", "k1", "renewal", 1100, "2026-03-04T00:00:00.000Z", "wallet:dp3"); // from the wallet: counted in the wallet
    campaign("ad1", "k1", 30_000_000, "2026-01-10T00:00:00.000Z");
    monthEnd("ad1", "2026-01", 1_000_000);
    monthEnd("ad1", "2026-02", 5_000_000);
    campaign("ad2", "k1", 70_000_000, "2026-01-10T00:00:00.000Z"); // February's end without numbers: unknown, left out
    monthEnd("ad2", "2026-02", 0, 0);
    campaign("ad3", "k1", 40_000_000, "2026-01-10T00:00:00.000Z", "2026-02-20T00:00:00.000Z"); // closed in February
    // k2: 90 cents of AI: noise
    spend("u1", "k2", "spend", MIN_COST_MICROS - 100_000, "2026-03-05T00:00:00.000Z");
    // Phones: k1's; a released one not
    phone("PN1", "k1", "+31201234567", "NL");
    phone("PN2", "k1", "+14155550123", "US", "2026-03-01T00:00:00.000Z");

    let reads = 0;
    const counted = { ...DB, prepare: (sql: string) => ((reads += 1), DB.prepare(sql)) } as D1Database;
    const x = await companyExtras(counted, "u1", now);
    assert.equal(reads, 7, "one read per kind: MCP calls, traffic, phones, revenue, wallet, domains, ads");
    const k1 = x.get("k1")!;
    assert.deepEqual(k1.traffic, { visitors: 25, trend: "up" });
    assert.deepEqual(k1.phones, [{ number: "+31201234567", text: "+31 20 123 4567" }]);
    assert.deepEqual(k1.money.revenue, [{ currency: "eur", amount: 4000 }]);
    assert.deepEqual(k1.money.costParts, [
      { what: "Ads", micros: 25_000_000 },
      { what: "Domains", micros: 10_000_000 },
      { what: "Phone and WhatsApp", micros: 2_000_000 },
      { what: "Apps and AI", micros: 1_500_000 }
    ]);
    assert.equal(k1.money.costMicros, 38_500_000);
    assert.deepEqual(x.get("k2")?.traffic, { signups: 1 }, "19 visitors: hidden; 1 sign-up: shown");
    assert.deepEqual(x.get("k2")?.money, { revenue: [], costMicros: 0, costParts: [] }, "refunded revenue and under $1 of cost: nothing");
    assert.deepEqual(x.get("k3")?.traffic, { visitors: 30 });
    assert.ok(!x.has("k5") && !x.has("x1"), "nothing: no entry; Carol's company: never");

    // The 1st of April (March's end written for the ads): March is last month; only the phone is left
    monthEnd("ad1", "2026-03", 30_000_000);
    monthEnd("ad2", "2026-03", 70_000_000);
    const april = await companyExtras(DB, "u1", Date.parse("2026-04-01T00:00:00Z"));
    assert.deepEqual(april.get("k1"), {
      traffic: {},
      phones: [{ number: "+31201234567", text: "+31 20 123 4567" }],
      money: { revenue: [], costMicros: 0, costParts: [] }
    });
    assert.ok(!april.has("k2") && !april.has("k3"));
  } finally {
    clearNumbers();
  }
});

await test("/dashboard: visitors (with the trend), forms sent, revenue, cost (its parts in the title) and phones on the company's line; money for the owner only; a company with nothing: no line", async () => {
  clearNumbers();
  const m = monthOf(Date.now());
  try {
    traffic("k1", m.today, 1234, 3);
    traffic("k1", m.prevFrom, 900);
    charge("ch_now", "k1", m.from, 4000);
    spend("u1", "k1", "spend", 1_500_000, m.from);
    spend("u1", "k1", "phone", 2_000_000, m.from);
    phone("PN1", "k1", "+31201234567", "NL");
    const html = await (await call("/dashboard", { headers: { cookie: adaCookie } })).text();
    const row = (page: string, id: string) => {
      const at = page.indexOf(`<a class="name" href="/dashboard/${SLUG[id]}">`);
      return at < 0 ? "" : page.slice(at, page.indexOf("</li>", at));
    };
    const k1 = row(html, "k1");
    assert.match(k1, /<span title="Visitors this month, up on the same days last month"><svg[^>]*>[\s\S]*?<\/svg>1,234<span class="up">↑<\/span><\/span>/);
    assert.match(k1, /<span title="Forms sent this month, log-ins and spam included"><svg[^>]*>[\s\S]*?<\/svg>3<\/span>/);
    assert.match(k1, /<span class="rev" title="Revenue this month"><svg[^>]*>[\s\S]*?<\/svg>€40\.00<\/span>/);
    assert.match(k1, /<span title="Cost this month: Phone and WhatsApp \$2\.00 · Apps and AI \$1\.50"><svg[^>]*>[\s\S]*?<\/svg>\$3\.50<\/span>/);
    assert.match(k1, /<span title="Phone"><svg[^>]*>[\s\S]*?<\/svg>\+31 20 123 4567<\/span>/);
    assert.ok(!/Visitors|Revenue|Cost|Phone|class="soc"/.test(row(html, "k5")), "nothing: no line");
    // The menu's Approvals number is the one 0 that shows
    assert.ok(!/\$0|€0|>0</.test(html.replace(/<header class="opn">[\s\S]*?<\/header>/, "")), "never a zero");
    // Bob (an admin of Client One): its visitors and phone; not the owner's money
    const bobs = row(await (await call("/dashboard", { headers: { cookie: bobCookie } })).text(), "k1");
    assert.ok(bobs.includes("1,234") && bobs.includes("+31 20 123 4567"));
    assert.ok(!bobs.includes("€40.00") && !bobs.includes("Cost this month"), "money: the owner's only");
  } finally {
    clearNumbers();
  }
});

await test("before migration 0112 (or any numbers table missing): /dashboard works without that kind", async () => {
  main.exec(`ALTER TABLE company_traffic_day RENAME TO company_traffic_day_off`);
  try {
    phone("PN1", "k1", "+31201234567", "NL");
    const res = await call("/dashboard", { headers: { cookie: adaCookie } });
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes("+31 20 123 4567"), "the other kinds still there");
  } finally {
    main.exec(`ALTER TABLE company_traffic_day_off RENAME TO company_traffic_day`);
    clearNumbers();
  }
});

// ---------- /dashboard: MCP calls this week ----------

await test("lastDays: the last 7 UTC days, oldest first, ending today; mcpShown: 0 on a day without, nothing when the week adds up to 0", () => {
  assert.equal(MCP_DAYS, 7);
  const want = ["2026-02-23", "2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01"];
  assert.deepEqual(lastDays(Date.parse("2026-03-01T00:00:00.000Z")), want, "the first ms of a day: that day is today");
  assert.deepEqual(lastDays(Date.parse("2026-03-01T23:59:59.999Z")), want, "its last ms: still today");
  assert.equal(lastDays(Date.parse("2026-03-02T00:00:00.000Z"))[6], "2026-03-02");
  assert.equal(lastDays(Date.parse("2026-01-03T10:00:00Z"))[0], "2025-12-28", "across a year");
  assert.deepEqual(mcpShown(want, new Map([["2026-02-24", 3], ["2026-03-01", 1]])), [0, 3, 0, 0, 0, 0, 1]);
  assert.equal(mcpShown(want, new Map([["2026-02-24", 0]])), undefined, "all 0: hidden");
  assert.equal(mcpShown(want, undefined), undefined, "none: hidden");
  assert.equal(mcpShown(want, new Map([["2026-02-22", 9]])), undefined, "only before the week: hidden");
});

await test("MCP calls per company and UTC day: the last 7 days up to today, failed calls too, a link's use not; another's company never", async () => {
  clearNumbers();
  const now = Date.parse("2026-03-15T12:00:00Z");
  try {
    mcpRow("k1", "2026-03-15T00:00:00.000Z"); // today's first ms
    mcpRow("k1", "2026-03-15T11:59:00.000Z", "deployApp", 0); // failed: counts
    mcpRow("k1", "2026-03-14T23:59:59.999Z"); // yesterday's last ms
    mcpRow("k1", "2026-03-09T00:00:00.000Z"); // the week's first day
    mcpRow("k1", "2026-03-08T23:59:59.999Z"); // before the week
    mcpRow("k1", "2026-03-16T00:00:00.000Z"); // tomorrow (a clock ahead)
    for (const t of NOT_TOOL_CALLS) mcpRow("k1", "2026-03-15T10:00:00.000Z", t); // a link's use: not a tool call
    for (const t of NOT_TOOL_CALLS) mcpRow("k2", "2026-03-15T10:00:00.000Z", t);
    mcpRow("k3", "2026-03-12T08:00:00.000Z");
    mcpRow("x1", "2026-03-15T08:00:00.000Z"); // Carol's
    const x = await companyExtras(DB, "u1", now);
    assert.deepEqual(x.get("k1")?.mcpCalls, [1, 0, 0, 0, 0, 1, 2]);
    assert.deepEqual(x.get("k3")?.mcpCalls, [0, 0, 0, 1, 0, 0, 0]);
    assert.ok(!x.get("k2")?.mcpCalls, "only links used: no calls");
    assert.ok(!x.has("x1"), "Carol's company: never");
    // 8 days on (the week from the 17th): none of it
    assert.ok(![...(await companyExtras(DB, "u1", now + 8 * 86_400_000)).values()].some((e) => e.mcpCalls));
  } finally {
    clearNumbers();
  }
});

await test("sparkHtml: a 60x16 line with 7 points, the last one marked, the numbers in the title, no text; all 0 or none: nothing", () => {
  assert.equal(sparkHtml(undefined), "");
  assert.equal(sparkHtml([0, 0, 0, 0, 0, 0, 0]), "");
  const h = sparkHtml([12, 0, 3, 0, 0, 0, 1500]);
  assert.match(h, /^<span class="spark" title="MCP calls, last 7 days: 12 · 0 · 3 · 0 · 0 · 0 · 1,500 \(1,515 in all\)"><svg viewBox="0 0 60 16"[^>]*aria-hidden="true">/);
  const pts = h.match(/points="([^"]+)"/)![1].split(" ").map((p) => p.split(",").map(Number));
  assert.equal(pts.length, 7);
  assert.deepEqual(pts[0][0], 1);
  assert.deepEqual(pts[6], [59, 1], "the highest at the top, the last at the right");
  assert.ok(pts.every(([x, y]) => x >= 0 && x <= 60 && y >= 0 && y <= 16));
  assert.equal(pts[1][1], 15, "0 at the bottom");
  assert.ok(!/>[^<]+</.test(h), "no text in it");
});

await test("/dashboard: the sparkline on the company each call named, for everyone in it; a week without calls: none", async () => {
  clearNumbers();
  reset();
  try {
    // Over MCP, naming Client Two: counted there, today
    assert.equal((await tool(ada, "updateCompany", { company: "client-two", parent: null })).isError, false);
    assert.equal((await tool(ada, "updateCompany", { company: "k2", parent: null })).isError, false);
    assert.deepEqual(
      q(`SELECT company_id, COUNT(*) AS n FROM mcp_call GROUP BY company_id`),
      [{ company_id: "k2", n: 2 }]
    );
    // Client One (Bob is its admin): a call yesterday
    mcpRow("k1", new Date(Date.parse(lastDays(Date.now())[5]) + 3600_000).toISOString());
    const row = (page: string, id: string) => {
      const at = page.indexOf(`<a class="name" href="/dashboard/${SLUG[id]}">`);
      return at < 0 ? "" : page.slice(at, page.indexOf("</li>", at));
    };
    const html = await (await call("/dashboard", { headers: { cookie: adaCookie } })).text();
    assert.match(row(html, "k2"), /<span class="spark" title="MCP calls, last 7 days: 0 · 0 · 0 · 0 · 0 · 0 · 2 \(2 in all\)"><svg viewBox="0 0 60 16"/);
    assert.match(row(html, "k1"), /title="MCP calls, last 7 days: 0 · 0 · 0 · 0 · 0 · 1 · 0 \(1 in all\)"/);
    for (const id of ["a1", "k3", "k5"]) assert.ok(!row(html, id).includes("spark"), `${id}: no calls, no line`);
    assert.ok(html.includes(".soc .spark svg{width:60px;height:16px;color:var(--forest)}"), "the page's own colour (light and dark)");
    // Bob, an admin of Client One: sees it; Client Two isn't his
    const bobs = await (await call("/dashboard", { headers: { cookie: bobCookie } })).text();
    assert.match(row(bobs, "k1"), /class="spark"/);
    assert.equal(row(bobs, "k2"), "");
  } finally {
    clearNumbers();
    reset();
  }
});

await test("before migration 0113 (no index): the same numbers", async () => {
  main.exec(`DROP INDEX mcp_call_company`);
  try {
    mcpRow("k1", new Date().toISOString());
    assert.deepEqual((await companyExtras(DB, "u1")).get("k1")?.mcpCalls, [0, 0, 0, 0, 0, 0, 1]);
  } finally {
    main.exec(readFileSync(join(ROOT, "migrations/0113_mcp_call_company.sql"), "utf8"));
    clearNumbers();
  }
});

// ---------- The EU mark (eu-mark.ts) ----------

await test("the EU mark: a company stored in the EU (region 'eu') has it after its name on /dashboard and on its page, to /security#eu; the others don't; before migration 0188: none, no error", async () => {
  const row = (page: string, id: string) => {
    const at = page.indexOf(`<a class="name" href="/dashboard/${SLUG[id]}">`);
    return at < 0 ? "" : page.slice(at, page.indexOf("</li>", at));
  };
  const mark = `<a class="eu" title="${EU_MARK_TEXT}" aria-label="Stored in the EU" href="/security#eu"><svg `;
  const err = console.error;
  const logged: string[] = [];
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    assert.ok(!(await (await call("/dashboard", { headers: { cookie: adaCookie } })).text()).includes('class="eu"'), "no region column: no mark");
  } finally {
    console.error = err;
  }
  assert.deepEqual(logged.filter((l) => /eu mark/.test(l)), [], "and nothing logged for it");
  main.exec(readFileSync(join(ROOT, "migrations/0188_company_region.sql"), "utf8"));
  main.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'k5'`);
  try {
    const html = await (await call("/dashboard", { headers: { cookie: adaCookie } })).text();
    assert.ok(row(html, "k5").startsWith(`<a class="name" href="/dashboard/${SLUG.k5}">Zeta</a>${mark}`), row(html, "k5").slice(0, 200));
    for (const id of ["a1", "k1", "k2", "k3", "k4"]) assert.ok(row(html, id) && !row(html, id).includes('class="eu"'), `${id}: no mark`);
    assert.equal(html.split('class="eu"').length - 1, 1, "one mark");
    assert.ok(html.includes(".eu svg{display:block;width:14px;height:14px"), "its CSS");
    assert.equal((row(html, "k5").match(/<polygon /g) || []).length, 12, "12 stars");
    const page = await (await call(`/dashboard/${SLUG.k5}`, { headers: { cookie: adaCookie } })).text();
    assert.ok(page.includes(`<h1>Zeta${mark}`), "the company page's header");
    assert.ok(!(await (await call(`/dashboard/${SLUG.k1}`, { headers: { cookie: adaCookie } })).text()).includes('class="eu"'), "not on another's page");
    assert.match(readFileSync(join(ROOT, "public/security.html"), "utf8"), /<tr id="eu"><td>EU companies<\/td>/, "the anchor it links to");
  } finally {
    main.exec(`UPDATE "company" SET region = NULL WHERE id = 'k5'`);
  }
});

// ---------- Before migration 0108 ----------

await test("before migration 0108: /dashboard and the company page work (no select change), setting a parent answers it isn't on yet", async () => {
  main.exec(`DROP TABLE company_parent`);
  try {
    assert.equal((await call("/dashboard", { headers: { cookie: adaCookie } })).status, 200);
    assert.equal((await call("/dashboard/client-one", { headers: { cookie: adaCookie } })).status, 200);
    const r = await tool(ada, "updateCompany", { company: "k1", parent: "a1" });
    assert.ok(r.isError && /isn't on yet/.test(r.data.error), JSON.stringify(r.data));
    assert.deepEqual(effectiveParents([], new Set()), new Map());
  } finally {
    main.exec(readFileSync(join(ROOT, "migrations/0108_company_parent.sql"), "utf8"));
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
