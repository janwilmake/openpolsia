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
// page's "Under" form (same origin only, the refusal as a fixed line,
// signed out, another's company); /dashboard's markup at depths 0 to 3;
// before migration 0108 nothing breaks.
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
import { toolRole } from "../src/platform/members";
import { isAuditedCall } from "../src/mcp/mcp-tool-meta";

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
  "0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard",
  "0093_domain_import", "0096_company_repo", "0106_company_app", "0107_dashboard_links", "0072_members", "0085_company_audit", "0108_company_parent"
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
const company = (id: string, owner: string, name: string, slug: string) =>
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
    secretsCard: async () => ({ secrets: [], apps: [], owner: true, accountOn: false, shared: false }),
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
  // What a handover does to the rows (members.ts handOverAny): Carol owns it, Ada an admin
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

await test("MCP listCompanies: under (the parent's slug) for the caller only", async () => {
  reset();
  await setCompanyParent(DB, "u1", "k1", "a1");
  const ada1 = (await tool(ada, "listCompanies")).data.companies;
  assert.equal(ada1.find((c: any) => c.slug === "client-one").under, "agency");
  assert.equal(ada1.find((c: any) => c.slug === "agency").under, undefined);
  const bob1 = (await tool(bob, "listCompanies")).data.companies;
  assert.equal(bob1.find((c: any) => c.slug === "client-one").under, undefined);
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

// ---------- The company page's "Under" form ----------

const adaCookie = await sessionCookie("u1");
const bobCookie = await sessionCookie("u2");
const post = (path: string, body: string, headers: Record<string, string>) => call(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body });

await test("the company page: a small Under select of the user's other companies (not itself or under it), the current one selected, escaped", async () => {
  reset();
  await setCompanyParent(DB, "u1", "k1", "a1");
  await setCompanyParent(DB, "u1", "k2", "k1");
  const html = await (await call("/dashboard/k1", { headers: { cookie: adaCookie } })).text();
  const form = html.slice(html.indexOf('<form class="under"'), html.indexOf("</form>", html.indexOf('<form class="under"')) + 7);
  assert.ok(form.startsWith('<form class="under" method="post" action="/api/company/k1/parent"><label>Under <select name="parent" onchange="this.form.submit()"><option value="">—</option>'), form);
  assert.ok(form.includes('<option value="a1" selected>Agency &lt;b&gt;</option>') && !html.includes("Agency <b>"));
  assert.ok(!form.includes('value="k1"') && !form.includes('value="k2"'), "not itself or its child");
  assert.ok(form.includes('value="k3"') && !form.includes('value="x1"') && !form.includes('value="b1"'));
  assert.ok(!form.includes('class="err"'));
  // Bob's page of k1: his own (none), Ada's companies he isn't in not offered
  const bobs = await (await call("/dashboard/k1", { headers: { cookie: bobCookie } })).text();
  assert.ok(bobs.includes('<option value="" selected>—</option><option value="a1">Agency &lt;b&gt;</option><option value="b1">Bob Co</option></select>'), bobs.slice(bobs.indexOf("<form class=\"under\""), bobs.indexOf("</form>", bobs.indexOf("<form class=\"under\""))));
});

await test("the Under form: a same-origin POST saves and goes back; cross-site refused; a refusal as a fixed line; signed out and another's company change nothing; not in the activity", async () => {
  reset();
  const same = { cookie: adaCookie, "sec-fetch-site": "same-origin" };
  const res = await post("/api/company/k1/parent", "parent=a1", same);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), ORIGIN + "/dashboard/k1");
  assert.equal(parentOf("u1", "k1"), "a1");
  // Cross-site: refused before it is read (worker.ts isCrossSiteWrite)
  for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
    const r = await post("/api/company/k1/parent", "parent=", { cookie: adaCookie, ...h });
    assert.equal(r.status, 403, JSON.stringify(h));
  }
  assert.equal(parentOf("u1", "k1"), "a1");
  // A refusal: back with a code; the page shows its fixed line
  const loop = await post("/api/company/a1/parent", "parent=k1", same);
  assert.equal(loop.headers.get("location"), ORIGIN + "/dashboard/a1?under=loop");
  const page = await (await call("/dashboard/a1?under=loop", { headers: { cookie: adaCookie } })).text();
  assert.ok(page.includes('<span class="err" role="alert">That one is under this company.</span></form>'));
  await setCompanyParent(DB, "u1", "k2", "k1");
  await setCompanyParent(DB, "u1", "k3", "k2");
  assert.equal((await post("/api/company/k4/parent", "parent=k3", same)).headers.get("location"), ORIGIN + "/dashboard/k4?under=depth");
  assert.ok((await (await call("/dashboard/k4?under=depth", { headers: { cookie: adaCookie } })).text()).includes(">Too deep: at most 3 levels.</span>"));
  assert.equal((await post("/api/company/k4/parent", "parent=x1", same)).headers.get("location"), ORIGIN + "/dashboard/k4?under=parent");
  // Nothing from the URL is shown
  const odd = await (await call("/dashboard/k4?under=%3Cscript%3E", { headers: { cookie: adaCookie } })).text();
  assert.ok(!odd.includes('class="err"') && !odd.includes("<script>alert"));
  // Clear: "—"
  assert.equal((await post("/api/company/k1/parent", "parent=", same)).headers.get("location"), ORIGIN + "/dashboard/k1");
  assert.equal(parentOf("u1", "k1"), null);
  // Signed out: nothing saved; another's company: to /dashboard
  const out = await post("/api/company/k1/parent", "parent=a1", { "sec-fetch-site": "same-origin" });
  assert.equal(out.status, 303);
  assert.equal(parentOf("u1", "k1"), null);
  const other = await post("/api/company/x1/parent", "parent=a1", same);
  assert.equal(other.headers.get("location"), ORIGIN + "/dashboard");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_parent WHERE company_id = 'x1'`)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE via = 'page'`)[0].n, 0);
});

// ---------- /dashboard ----------

await test("/dashboard: children right under their parent, indented a step per level (d1 to d3), A to Z within each level; another member's shows none of it", async () => {
  reset();
  for (const [c, p] of [["k3", "a1"], ["k1", "a1"], ["k2", "k1"], ["k4", "k2"]]) assert.ok("ok" in (await setCompanyParent(DB, "u1", c, p)), c);
  const html = await (await call("/dashboard", { headers: { cookie: adaCookie } })).text();
  const rows = [...html.matchAll(/<li(?: class="(d\d)")?><span class="co"><a class="name" href="\/dashboard\/([^"]+)">/g)].map((m) => `${m[2]}:${m[1] || "d0"}`);
  assert.deepEqual(rows, ["a1:d0", "k1:d1", "k2:d2", "k4:d3", "k3:d1", "h1:d0", "k5:d0"]);
  assert.ok(/\.rows\.cos li\.d1\{margin-left:20px/.test(html) && /@media \(max-width:640px\)\{[\s\S]*\.rows\.cos li\.d1\{margin-left:12px\}/.test(html), "the indent shrinks on a phone");
  const bobs = await (await call("/dashboard", { headers: { cookie: bobCookie } })).text();
  assert.ok(!/<li class="d\d">/.test(bobs));
});

// ---------- Before migration 0108 ----------

await test("before migration 0108: /dashboard and the company page work (no select change), setting a parent answers it isn't on yet", async () => {
  main.exec(`DROP TABLE company_parent`);
  try {
    assert.equal((await call("/dashboard", { headers: { cookie: adaCookie } })).status, 200);
    assert.equal((await call("/dashboard/k1", { headers: { cookie: adaCookie } })).status, 200);
    const r = await tool(ada, "updateCompany", { company: "k1", parent: "a1" });
    assert.ok(r.isError && /isn't on yet/.test(r.data.error), JSON.stringify(r.data));
    assert.equal((await post("/api/company/k1/parent", "parent=a1", { cookie: adaCookie, "sec-fetch-site": "same-origin" })).headers.get("location"), ORIGIN + "/dashboard/k1?under=off");
    assert.deepEqual(effectiveParents([], new Set()), new Map());
  } finally {
    main.exec(readFileSync(join(ROOT, "migrations/0108_company_parent.sql"), "utf8"));
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
