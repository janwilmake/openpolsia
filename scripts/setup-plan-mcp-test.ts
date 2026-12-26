// Checks for the setup plan over MCP (setup-plan.ts; Firmkit company files:
// plans/setup-plan.md, step 3): node scripts/check.mjs setup-plan-mcp. The
// real worker with D1 on Node's SQLite (every migration), a fake company DO
// that runs the real company tools. Covered, at /mcp/latest: updateCompany
// setup saves the whole plan (founder, teammate, routine), refuses what
// isn't on the menu and other fields beside it, [] and null; whoami and
// companyOverview have setupPlan, and whoami no setup list; the
// instructions explain the plan and name the company's. At /mcp: a call
// with setup is refused, whoami and companyOverview have no setupPlan, the
// instructions don't name it (the freeze test holds the rest).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import "../src/late-part";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { appDataInDo } from "../src/mcp/mcp-apps";
import { SETUP_PLAN_LINE } from "../src/platform/setup-plan";
import { fileObjects } from "./file-index-fakes";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const exec = (q: string, args: any[]) => {
    if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
    const results = (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
    return { success: true, results, meta: { changes: 0, last_row_id: 0 } };
  };
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = exec(q, args).results[0];
      return r ? (col ? r[col] : r) : null;
    },
    all: async () => exec(q, args),
    run: async () => exec(q, args),
    _exec: () => exec(q, args)
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
main.exec("PRAGMA foreign_keys = OFF");
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);

const ORIGIN = "https://openpolsia.com";
const nowIso = new Date().toISOString();

run(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES ('cl', 'Claude', '["https://claude.ai/api/mcp/auth_callback"]', 'dcr', ?)`, nowIso);
for (const [id, email] of [
  ["u1", "ada@example.com"],
  ["u2", "bob@example.com"]
]) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, id, email, nowIso, nowIso);
}
run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Canal Cuts', 'canal-cuts', 'idea', ?, 1)`, nowIso);
run(`INSERT INTO business_fit (company_id, type_id, gaps, at) VALUES ('c1', 'salon', '', ?)`, nowIso);
run(`INSERT INTO company_app (company_id, name, live) VALUES ('c1', 'site', 1)`);
// Bob: a member
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', ?)`, nowIso);

/** A connection of the user's, with a token for each address */
function connect(userId: string): Record<"/mcp" | "/mcp/latest", string> {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`, grant, userId, nowIso);
  const out = {} as Record<"/mcp" | "/mcp/latest", string>;
  for (const path of ["/mcp", "/mcp/latest"] as const) {
    const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
    run(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`, createHash("sha256").update("mcp:" + token).digest("hex"), grant, ORIGIN + path, Date.now() + 3600_000, Date.now());
    out[path] = token;
  }
  return out;
}

const fakes: Record<string, ReturnType<typeof fakeCompany>> = {};
const co = (id: string) => {
  if (!fakes[id]) {
    fakes[id] = fakeCompany({ companyId: id });
    fakes[id].sql.exec("CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, created_at TEXT, needs_reply INTEGER NOT NULL DEFAULT 0)");
  }
  return fakes[id];
};
const rowOf = (id: string) => q(`SELECT c.slug, c.name, u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`, id)[0];
const fileIdx = fileObjects(DB);
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    ...fileIdx.door(id),
    mcpCall: async (caller: McpCaller, name: string, args: unknown) => {
      const row = rowOf(id);
      return mcpRunTool(mcpContext({ sql: co(id).sql, db: DB, apps: co(id).apps, companyId: id, companySlug: row.slug, companyName: row.name, userEmail: row.email, paid: true, mailDryRun: true } as any, caller), name, args);
    },
    mcpAppData: async (_c: unknown, what: "cards" | "overview") => appDataInDo({ sql: co(id).sql, apps: co(id).apps, slug: rowOf(id).slug, site: { slug: rowOf(id).slug, domain: null } }, what as "overview"),
    mcpAccountNote: async () => {},
    // The setup plan's facts in the object (company-do.ts setupFacts)
    setupFacts: async () => ({ privacy: false, installable: false, newsletter: null }),
    accountExport: async () => ({}),
    forgetPerson: async () => 0,
    fetch: async () => Response.json({ ok: true })
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "g" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
globalThis.fetch = (async (input: any) => {
  throw new Error("no network in checks: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

let rpcId = 1;
async function rpc(token: string, path: string, method: string, params: unknown): Promise<any> {
  const req = new Request(ORIGIN + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18", "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
  });
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res.json();
}
async function tool(token: string, path: string, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any; text: string }> {
  const r = await rpc(token, path, "tools/call", { name, arguments: args });
  assert.ok(r.result, JSON.stringify(r));
  const text = r.result.content.map((c: any) => c.text).join("\n");
  let data: any = null;
  try {
    data = JSON.parse(r.result.content[0].text);
  } catch {}
  return { isError: !!r.result.isError, data, text };
}
const LATEST = "/mcp/latest";
const ada = connect("u1");
const bob = connect("u2");
const stored = () => q(`SELECT setup_plan, setup_source FROM "company" WHERE id = 'c1'`)[0];

await test("/mcp/latest: whoami and companyOverview have the plan (the type's default), whoami no setup list", async () => {
  const who = await tool(ada[LATEST], LATEST, "whoami", { company: "canal-cuts" });
  assert.equal(who.isError, false, who.text);
  assert.equal(who.data.setupPlan, "✓ site · ○ form · ○ booking · ○ google-business · ○ socials", who.text);
  assert.ok(!("setup" in who.data), "the old list is /mcp's");
  const over = await tool(ada[LATEST], LATEST, "companyOverview", { company: "canal-cuts" });
  assert.equal(over.isError, false, over.text);
  assert.match(over.text, /setupPlan: ✓ site · ○ form/);
});

await test("/mcp/latest updateCompany setup: the whole plan, its line back; the founder, a teammate, a routine; refusals", async () => {
  const r = await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: [{ item: "booking", why: "customers book by phone" }, "google-business", "site"] });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.setupPlan, "○ booking: customers book by phone · ○ google-business · ✓ site");
  assert.deepEqual(stored(), { setup_plan: '[{"item":"booking","why":"customers book by phone"},{"item":"google-business"},{"item":"site"}]', setup_source: "founder" });
  assert.equal((await tool(ada[LATEST], LATEST, "whoami", { company: "canal-cuts" })).data.setupPlan, r.data.setupPlan);
  // With the context, in one call
  const both = await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: ["booking"], stage: "live" });
  assert.equal(both.isError, false, both.text);
  assert.equal(both.data.context.stage, "live");
  // A teammate; a scheduled run of the owner's
  const team = await tool(bob[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: ["booking", "socials"] });
  assert.equal(team.isError, false, team.text);
  assert.equal(stored().setup_source, "teammate");
  const routine = await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: ["booking", "ads"], source: "routine" });
  assert.equal(routine.isError, false, routine.text);
  assert.equal(stored().setup_source, "routine");
  // Refused: off the menu, twice, beside another field
  const off = await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: ["tiktok-shop"] });
  assert.equal(off.isError, true, off.text);
  assert.match((await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: ["ads", "ads"] })).text, /ads twice/);
  assert.match((await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: ["ads"], name: "X" })).text, /Give setup alone/);
  assert.equal(stored().setup_plan, '[{"item":"booking"},{"item":"ads"}]', "nothing saved by a refusal");
  // [] no plan; null the default again
  const none = await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: [] });
  assert.match(none.data.setupPlan, /^none: no setup/);
  const back = await tool(ada[LATEST], LATEST, "updateCompany", { company: "canal-cuts", setup: null });
  assert.equal(back.isError, false, back.text);
  assert.equal(stored().setup_plan, null);
  assert.match(back.data.note, /default/);
});

await test("/mcp: a call with setup is refused, whoami and companyOverview have no setupPlan", async () => {
  const r = await tool(ada["/mcp"], "/mcp", "updateCompany", { company: "canal-cuts", setup: ["booking"] });
  assert.equal(r.isError, true, r.text);
  assert.equal(stored().setup_plan, null);
  const who = await tool(ada["/mcp"], "/mcp", "whoami", { company: "canal-cuts" });
  assert.equal(who.isError, false, who.text);
  assert.ok(!who.text.includes("setupPlan"), who.text);
  assert.ok(!(await tool(ada["/mcp"], "/mcp", "companyOverview", { company: "canal-cuts" })).text.includes("setupPlan"));
});

await test("the instructions: /mcp/latest explains the plan and names the company's; /mcp neither", async () => {
  const init = async (path: string) => (await rpc(ada[path as "/mcp"], path, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } })).result.instructions as string;
  const latest = await init(LATEST);
  assert.ok(latest.includes(SETUP_PLAN_LINE));
  assert.match(latest, /Setup plan of canal-cuts: ✓ site · ○ form/);
  assert.ok(!/Setup still open in/.test(latest), "not the old setup line too");
  const frozen = await init("/mcp");
  assert.ok(!frozen.includes("Setup plan"), "/mcp: nothing of the plan");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
