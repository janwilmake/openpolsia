// Checks for the agent's setRepoPublic (repos.ts): node scripts/check.mjs
// repo-public. The real worker (src/worker.ts) with D1 on Node's SQLite, and
// a fake company DO that runs the real company tools and the repo page's
// routes on a fake company (app-fakes.ts). Covered: the tool flips a repo
// public and private again (the same setRepoPublic as the page's switch:
// going private drops the clone proxy's read tokens), only the repo of the
// company the call names (the same name in another company stays), never
// in a company that isn't the caller's, never for a member (an admin's, as
// on the page), never the repo of all documents public (the founder, on its
// page); each call in the company's activity with who made it (refused ones
// as failed); the page's switch in the activity too; the tool's description
// asks to check for secrets and to tell the founder; the old "can't make a
// repo public" text is gone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, mcpToolList, type McpCaller } from "../src/mcp/mcp-tools";
import { handleRepoHostRoute } from "../src/capabilities/git/repos";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { toolRole } from "../src/platform/members";
import { isAuditedCall, TOOL_META } from "../src/mcp/mcp-tool-meta";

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
// Ada owns Acme and Beta; Bob is a member of Acme; Carol owns Carol Co
company("c1", "u1", "Acme", "acme");
company("c2", "u1", "Beta", "beta");
company("x1", "u3", "Carol Co", "carol-co");
main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', ?)`).run(nowIso);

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

// ---------- A fake company DO: the real company tools and repo routes ----------

const fakes: Record<string, ReturnType<typeof fakeCompany>> = {};
function companyOf(id: string) {
  if (!fakes[id]) {
    const co = fakeCompany({ companyId: id });
    co.sql.exec(REPO_TABLE_SQL);
    co.sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
    // The company's internal log (chat-note.ts): the agent's notes
    co.sql.exec("CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)");
    fakes[id] = co;
  }
  return fakes[id];
}
const slugOf = (id: string) => (q(`SELECT slug, name FROM "company" WHERE id = ?`, id)[0] || { slug: "x", name: "X" }) as { slug: string; name: string };
const toolCtx = (id: string, caller: McpCaller) => {
  const row = slugOf(id);
  const co = companyOf(id);
  return mcpContext({ sql: co.sql, db: DB, apps: co.apps, companyId: id, companySlug: row.slug, companyName: row.name, paid: true, mailDryRun: true } as any, caller);
};
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpCall: async (caller: McpCaller, name: string, args: unknown) => mcpRunTool(toolCtx(id, caller), name, args),
    mcpTools: async (caller: McpCaller) => mcpToolList(toolCtx(id, caller)),
    mcpAccountNote: async () => {},
    secretsCard: async () => ({ secrets: [], apps: [], owner: true, accountOn: false, shared: false }),
    // The repo pages' routes (company-do.ts: /repos-host/*)
    fetch: async (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/repos-host/")) return handleRepoHostRoute({ sql: companyOf(id).sql, db: DB, companyId: id, companySlug: slugOf(id).slug }, req, url);
      return Response.json({ ok: true });
    }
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
async function rpc(token: string, method: string, params: unknown): Promise<any> {
  main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'mcp_min:%'`).run();
  const res = await call("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
  });
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  return r.result;
}
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any }> {
  const r = await rpc(token, "tools/call", { name, arguments: args });
  const text = r.content[0].text;
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: !!r.isError, data };
}

// Repos: the same name in two companies; the repo of all documents
const repo = (companyId: string, name: string, folder: string, pub = 0) =>
  companyOf(companyId).sql.exec(
    "INSERT INTO repo (name, artifact_name, folder, created_at, public) VALUES (?, ?, ?, ?, ?)",
    name,
    `${companyId}--${name}`,
    folder,
    nowIso,
    pub
  );
repo("c1", "site", "apps/site");
repo("c1", "everything", "");
repo("c2", "site", "apps/site");
repo("x1", "site", "apps/site");
const isPublic = (companyId: string, name: string) => Number(([...companyOf(companyId).sql.exec("SELECT public FROM repo WHERE name = ?", name)][0] as any).public) === 1;
const proxyTokens = (companyId: string) => [...companyOf(companyId).sql.exec("SELECT id FROM repo_proxy_token")].length;
const audit = () => q(`SELECT company_id, actor_kind, actor_id, actor_label, via, action, detail, ok FROM company_audit ORDER BY id`);
const clearAudit = () => main.prepare(`DELETE FROM company_audit`).run();

const ada = connect("u1");
const bob = connect("u2");

// ---------- The tool ----------

await test("setRepoPublic: in the tool list, an admin's, audited; its description asks to check for secrets and to tell the founder", async () => {
  const list = await rpc(ada, "tools/list", {});
  const t = list.tools.find((x: any) => x.name === "setRepoPublic");
  assert.ok(t, "listed");
  assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ["company", "public", "repo"]);
  assert.equal(t.inputSchema.properties.public.type, "boolean");
  assert.match(t.description, /check it holds no secrets \(\.env, \.dev\.vars, keys\), and tell the founder which repo went public/);
  assert.equal(toolRole("setRepoPublic"), "admin");
  assert.ok(isAuditedCall("setRepoPublic", { repo: "site", public: true }));
  assert.equal(TOOL_META.setRepoPublic.annotations.destructiveHint, true);
  // Nothing says the agent can't make a repo public any more
  for (const x of list.tools) assert.ok(!/can't make a repo public|only the founder or an admin decides/.test(x.description), x.name);
});

await test("flips the repo of the company the call names, both ways; the same name elsewhere stays; going private drops the clone proxy's read tokens", async () => {
  clearAudit();
  const on = await tool(ada, "setRepoPublic", { company: "acme", repo: "site", public: true });
  assert.equal(on.isError, false, JSON.stringify(on.data));
  assert.equal(on.data.public, true);
  assert.equal(on.data.company, "Acme (acme)");
  assert.match(on.data.cloneCommand, /^git clone https:\/\/[^ ]+\/repo\/acme\/site\.git$/);
  assert.ok(isPublic("c1", "site"));
  assert.ok(!isPublic("c2", "site") && !isPublic("x1", "site"), "only Acme's");

  companyOf("c1").sql.exec("INSERT INTO repo_proxy_token (id, artifact_name, exp, token_enc) VALUES ('t1', 'c1--site', ?, 'x')", Date.now() + 3600_000);
  const off = await tool(ada, "setRepoPublic", { company: "acme", repo: "site", public: false });
  assert.equal(off.isError, false, JSON.stringify(off.data));
  assert.equal(off.data.public, false);
  assert.ok(!("cloneCommand" in off.data));
  assert.ok(!isPublic("c1", "site"));
  assert.equal(proxyTokens("c1"), 0, "the permanent clone address stops at once");

  // Beta (by id): only Beta's
  const beta = await tool(ada, "setRepoPublic", { company: "c2", repo: "site", public: true });
  assert.equal(beta.isError, false, JSON.stringify(beta.data));
  assert.ok(isPublic("c2", "site") && !isPublic("c1", "site"));
  assert.equal((await tool(ada, "setRepoPublic", { company: "beta", repo: "site", public: false })).isError, false);
  assert.ok(!isPublic("c2", "site"));
});

await test("in the company's activity, with who made it: each change on its own company", async () => {
  const rows = audit();
  assert.deepEqual(
    rows.map((r) => [r.company_id, r.action, r.ok]),
    [
      ["c1", "setRepoPublic", 1],
      ["c1", "setRepoPublic", 1],
      ["c2", "setRepoPublic", 1],
      ["c2", "setRepoPublic", 1]
    ]
  );
  for (const r of rows) {
    assert.equal(r.actor_kind, "mcp");
    assert.equal(r.actor_id, "u1");
    assert.equal(r.actor_label, "ada@example.com");
    assert.equal(r.via, "Claude");
    assert.match(r.detail, /site/);
  }
  assert.match(rows[0].detail, /true/);
  assert.match(rows[1].detail, /false/);
  // And a note in each company's internal log
  const notes = (id: string) => [...companyOf(id).sql.exec("SELECT content FROM chat_message WHERE source = 'mcp' ORDER BY created_at")].map((r: any) => r.content);
  assert.deepEqual(notes("c1"), ["(Note: An outside agent (MCP) made the repo `site` public.)", "(Note: An outside agent (MCP) made the repo `site` private.)"]);
  assert.equal(notes("c2").length, 2);
});

await test("refused: a company that isn't the caller's (not recorded there), a member (an admin's, recorded as failed), an unknown repo; nothing changes", async () => {
  clearAudit();
  const carol = await tool(ada, "setRepoPublic", { company: "carol-co", repo: "site", public: true });
  assert.equal(carol.isError, true);
  assert.ok(!isPublic("x1", "site"));
  assert.equal(audit().filter((r) => r.company_id === "x1").length, 0, "nothing in Carol's activity");

  const member = await tool(bob, "setRepoPublic", { company: "acme", repo: "site", public: true });
  assert.equal(member.isError, true, JSON.stringify(member.data));
  assert.ok(!isPublic("c1", "site"));
  const bobRows = audit().filter((r) => r.actor_id === "u2");
  assert.deepEqual(bobRows.map((r) => [r.company_id, r.action, r.ok]), [["c1", "setRepoPublic", 0]]);

  const none = await tool(ada, "setRepoPublic", { company: "acme", repo: "nope", public: true });
  assert.equal(none.isError, true);
  assert.match(JSON.stringify(none.data), /No repo named/);
});

await test("the repo of all documents: never public from here (the founder, on its page); private is fine", async () => {
  const r = await tool(ada, "setRepoPublic", { company: "acme", repo: "everything", public: true });
  assert.equal(r.isError, true);
  assert.match(r.data.error, /all of the company's documents: only the founder makes it public, on its page https:\/\/[^ ]+\/repo\/acme\/everything/);
  assert.ok(!isPublic("c1", "everything"));
  assert.equal((await tool(ada, "setRepoPublic", { company: "acme", repo: "everything", public: false })).isError, false);
});

await test("the page's Public switch: the same flag, in the activity with who did it", async () => {
  clearAudit();
  const cookie = await sessionCookie("u1");
  const res = await call("/api/repo/acme/site/public", {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "sec-fetch-site": "same-origin", origin: ORIGIN },
    body: JSON.stringify({ public: true })
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok(isPublic("c1", "site"));
  const rows = audit();
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ...rows[0], detail: JSON.parse(rows[0].detail) },
    { company_id: "c1", actor_kind: "user", actor_id: "u1", actor_label: "ada@example.com", via: "page", action: "repo.public", detail: { repo: "site", public: true }, ok: 1 }
  );
  // And the agent turns it off again
  assert.equal((await tool(ada, "setRepoPublic", { company: "acme", repo: "site", public: false })).isError, false);
  assert.ok(!isPublic("c1", "site"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
