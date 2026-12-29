// Checks for the company's context and log (company-context.ts,
// company-log.ts, the companyLog tool, updateCompany's oneLiner, stage and
// kpis; migration 0134): node scripts/check.mjs company-context. The real
// worker with D1 on Node's SQLite (every migration, in order), a fake
// company DO that runs the real company tools on fake companies
// (app-fakes.ts), and the real CompanyDO for the export and the delete.
// Covered: the migration; the ISO week; updateCompany's fields round-trip,
// their caps, clearing, who may (a member: context only), the source
// (founder, teammate, routine, pass); companyLog add, resolve and list over
// MCP, who and mode from the caller (never an argument), the day's cap;
// momentum per mode and per ISO week, pending not counted, a resolve that
// moves it; the central fields after each log write; companyOverview's
// context (fields, log, context documents) and text; listCompanies' nested
// tree with each company's fields; whoami; the dashboard's row and
// /admin/context; dailyIdeas with the context, the log and the rule about a
// why in its text; the export has the log; a deleted company has none; a
// deleted account's entries say "deleted account"; before migration 0134
// nothing breaks. The log's rules: what an entry was for and what was done
// fixed once added, resolve only by its author, an admin or the owner (and
// it says who); routine only from the owner's own connection; KPIs merged
// by name without relabelling who wrote the rest; momentum pushed one at a
// time. The one-time pass (admin API): admins only, a founder's context
// document never overwritten or doubled, the caps (also the body's, before
// it is read), its log entry by OpenPolsia counted nowhere, the activity.
// Context documents (context-docs.ts): their names in several languages,
// in any folder but apps, repos, meetings and CRM ones, most relevant
// first; only a profile, plan, concept, context, About, mission or vision
// stops the pass writing a FIRM.md. The document "Business Profile" becomes
// FIRM.md once per company (firm-md.ts: ensureInit, the admin backfill), and
// readFile, writeFile and editFile take its old title for FIRM.md.
import { inEntry, notesNaming, tally } from "../src/platform/forgotten";
// @ts-ignore a script without types
import { countActivity } from "./forgotten-count.mjs";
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
import { CompanyDO } from "../src/platform/company-do";
import { accountOverview } from "../src/platform/overview";
import { contextItems } from "../src/platform/pages/account-pages";
import { adminContextHTML } from "../src/platform/pages/admin-context";
import { KPIS_CHARS, LINE_MAX, allContexts, contextChange, isoWeek, kpisOf, mergeKpis, readContexts, saveContext, saveMomentum, sourceOf, weekStart } from "../src/platform/company-context";
import { LOG_PER_DAY, addEntry, contextDocs, ensureLog, forgetLogPerson, listEntries, logExport, momentumOf, pushMomentum, resolveEntry } from "../src/platform/company-log";
import { IDEAS_TOOLS, runIdeasTool } from "../src/platform/ideas/ideas";
import { toolRole } from "../src/platform/tool-roles";
import { isAuditedCall } from "../src/mcp/mcp-tool-meta";
import { mcpInstructions } from "../src/mcp/mcp";
import { PROFILE_MAX, passMaterial, passWrite, profilePath } from "../src/platform/context-pass";
import { TRIAL_TOOLS, trialArgsProblem } from "../src/mcp/trial-rules";
import { DOC_REV_SQL, MCP_DOC_SOURCE, documentSource, markMcpDocuments } from "../src/platform/doc-store";
import { firmMdOnce, firmMdRename } from "../src/platform/firm-md";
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

// ---------- D1 on Node's SQLite, every migration ----------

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

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const DAY = 86400_000;
const nowIso = new Date().toISOString();

run(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES ('cl', 'Claude', '["https://claude.ai/api/mcp/auth_callback"]', 'dcr', ?)`, nowIso);
for (const [id, email] of [
  ["u1", "ada@example.com"],
  ["u2", "bob@example.com"],
  ["u3", "eve@example.com"]
]) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, id, email, nowIso, nowIso);
}
const company = (id: string, owner: string, name: string, slug: string) => run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'idea', ?, 1)`, id, owner, name, slug, nowIso);
company("c1", "u1", "Bakery <b>", "bakery");
company("c2", "u1", "Agency", "agency");
company("c3", "u1", "Client One", "client-one");
company("x1", "u3", "Eve Co", "eve-co");
// Bob: a member of the bakery
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', ?)`, nowIso);
run(`INSERT INTO company_parent (user_id, company_id, parent_id, updated_at) VALUES ('u1', 'c3', 'c2', ?)`, nowIso);

function connect(userId: string): string {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`, grant, userId, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  run(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`, hash, grant, ORIGIN + "/mcp", Date.now() + 3600_000, Date.now());
  return token;
}

// ---------- A fake company DO: the real company tools ----------

const fakes: Record<string, ReturnType<typeof fakeCompany>> = {};
const co = (id: string) => {
  if (!fakes[id]) {
    fakes[id] = fakeCompany({ companyId: id });
    // The inbox the overview counts (company-do.ts makes it)
    fakes[id].sql.exec("CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, created_at TEXT, needs_reply INTEGER NOT NULL DEFAULT 0)");
  }
  return fakes[id];
};
const rowOf = (id: string) => q(`SELECT c.slug, c.name, u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`, id)[0] || { slug: "x", name: "X", email: "x@example.com" };
// The companies' file index: in their objects (file-index.ts)
const fileIdx = fileObjects(DB);
let unreadable = "";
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
    // The one-time pass (context-pass.ts), as company-do.ts runs it
    passProfile: async () => profilePath(co(id).sql),
    passMaterial: async () => passMaterial(co(id).sql, co(id).apps.list(rowOf(id).slug)),
    passWrite: async (o: { profileMarkdown?: string; did: string }) => {
      const out = passWrite(co(id).sql, o);
      if (!("conflict" in out)) await pushMomentum(DB, co(id).sql, id);
      return out;
    },
    accountExport: async () => ({}),
    forgetPerson: async (e: string) => forgetLogPerson(co(id).sql, e),
    notesNaming: async () => {
      if (id === unreadable) throw new Error("down");
      return notesNaming(co(id).sql);
    },
    fetch: async () => Response.json({ ok: true })
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "g", ADMIN_EMAILS: "boss@example.com" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
globalThis.fetch = (async (input: any) => {
  throw new Error("no network in checks: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any; text: string }> {
  const req = new Request(ORIGIN + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18", "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } })
  });
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  const text = r.result.content[0].text;
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: !!r.result.isError, data, text };
}
const ada = connect("u1");
const bob = connect("u2");
const central = (id: string) => q(`SELECT context_line, context_stage, context_kpis, context_source, context_updated_at, momentum_week, momentum_team, momentum_engine FROM "company" WHERE id = ?`, id)[0];

// ---------- The migration and the week ----------

await test("migration 0134: the columns on the company row, empty at first", () => {
  const cols = q(`PRAGMA table_info("company")`).map((c) => c.name);
  for (const c of ["context_line", "context_stage", "context_kpis", "context_updated_at", "context_source", "momentum_week", "momentum_team", "momentum_engine"]) assert.ok(cols.includes(c), c);
  assert.deepEqual(Object.values(central("c1")), [null, null, null, null, null, null, null, null]);
});

await test("the ISO week: Monday to Sunday, UTC; the year of its Thursday", () => {
  const at = (s: string) => Date.parse(s);
  assert.equal(isoWeek(at("2026-12-14T00:00:00Z")), "2026-W51");
  assert.equal(isoWeek(at("2026-12-20T23:59:59Z")), "2026-W51");
  assert.equal(isoWeek(at("2026-12-21T00:00:00Z")), "2026-W52");
  assert.equal(isoWeek(at("2027-01-01T12:00:00Z")), "2026-W53");
  assert.equal(isoWeek(at("2021-01-03T12:00:00Z")), "2020-W53");
  assert.equal(isoWeek(at("2024-12-30T12:00:00Z")), "2025-W01");
  assert.equal(new Date(weekStart(at("2026-12-17T15:00:00Z"))).toISOString(), "2026-12-14T00:00:00.000Z");
});

// ---------- updateCompany ----------

await test("updateCompany: oneLiner, stage and kpis round-trip; the founder is the source", async () => {
  const kpis = [
    { name: "visitors", value: 120, period: "last 7 days", asOf: "2026-12-14" },
    { name: "paying customers", value: "unknown" }
  ];
  const r = await tool(ada, "updateCompany", { company: "bakery", oneLiner: "  Sourdough  boxes for offices\nin Utrecht ", stage: "first sign-ups", kpis });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.context.oneLiner, "Sourdough boxes for offices in Utrecht");
  assert.equal(r.data.context.stage, "first sign-ups");
  const today = new Date().toISOString().slice(0, 10);
  const saved = [kpis[0], { ...kpis[1], asOf: today }];
  assert.deepEqual(r.data.context.kpis, saved, "as of today when no day is given");
  const row = central("c1");
  assert.equal(row.context_line, "Sourdough boxes for offices in Utrecht");
  assert.equal(row.context_source, "founder");
  assert.ok(row.context_updated_at);
  assert.deepEqual(JSON.parse(row.context_kpis), saved);
  // Only what is named changes; null clears
  assert.equal((await tool(ada, "updateCompany", { company: "bakery", stage: "first paying customer" })).isError, false);
  assert.equal(central("c1").context_line, "Sourdough boxes for offices in Utrecht");
  assert.equal(central("c1").context_stage, "first paying customer");
  assert.equal((await tool(ada, "updateCompany", { company: "bakery", stage: null })).isError, false);
  assert.equal(central("c1").context_stage, null);
  await tool(ada, "updateCompany", { company: "bakery", stage: "first paying customer" });
  // With other fields in one call
  const both = await tool(ada, "updateCompany", { company: "agency", name: "Agency", oneLiner: "Websites for bakers" });
  assert.equal(both.isError, false, both.text);
  assert.equal(central("c2").context_line, "Websites for bakers");
});

await test("updateCompany: the caps (one line, stage, kpis count, size, a day), nothing saved", async () => {
  const before = central("c1");
  const bad: Record<string, unknown>[] = [
    { oneLiner: "x".repeat(LINE_MAX + 1) },
    { stage: "y".repeat(61) },
    { kpis: Array.from({ length: 9 }, (_, i) => ({ name: "k" + i, value: i })) },
    { kpis: [{ name: "a", value: 1, asOf: "14 Dec" }] },
    { kpis: [{ name: "a", value: 1 }, { name: "A", value: 2 }] },
    { kpis: [{ name: "", value: 1 }] },
    { kpis: [{ name: "a", value: "v".repeat(41) }] },
    { oneLiner: "ok", kpis: [{ name: "a", value: 1, period: "p".repeat(31) }] }
  ];
  for (const b of bad) {
    const r = await tool(ada, "updateCompany", { company: "bakery", ...b });
    assert.equal(r.isError, true, JSON.stringify(b));
  }
  assert.deepEqual(central("c1"), before);
  // The stored JSON stays under its cap, whatever is sent
  const long = Array.from({ length: 8 }, (_, i) => ({ name: "n".repeat(39) + i, value: "v".repeat(40), period: "p".repeat(30), asOf: "2026-12-14" }));
  assert.ok(JSON.stringify(long).length > KPIS_CHARS);
  assert.match(String((kpisOf(long) as any).error), /too long/);
  assert.deepEqual(contextChange({ oneLiner: "" }), { oneLiner: null });
  // Merged by name: at most 8 with the saved ones
  const eight = Array.from({ length: 8 }, (_, i) => ({ name: "k" + i, value: i, asOf: "2026-12-14" }));
  assert.match(String((mergeKpis(eight, [{ name: "new", value: 1 }]) as any).error), /at most 8 in all/);
  assert.equal((mergeKpis(eight, [{ name: "K3", value: 9 }]) as any).kpis[3].value, 9, "by name, any case");
  assert.equal((mergeKpis(eight, [{ name: "k3", remove: true }, { name: "new", value: 1 }]) as any).kpis.length, 8);
});

await test("updateCompany kpis: only the ones named change, a remove is explicit, null drops all; KPI values don't relabel who wrote the rest", async () => {
  const before = central("c1");
  const r = await tool(ada, "updateCompany", { company: "bakery", kpis: [{ name: "visitors", value: 125, asOf: "2026-12-15" }], source: "routine" });
  assert.equal(r.isError, false, r.text);
  const k = JSON.parse(central("c1").context_kpis);
  assert.deepEqual(k.map((x: any) => [x.name, x.value]), [["visitors", 125], ["paying customers", "unknown"]]);
  assert.equal(central("c1").context_source, before.context_source, "KPI values alone: the one line's and stage's source stays");
  assert.equal(central("c1").context_updated_at, before.context_updated_at);
  await tool(ada, "updateCompany", { company: "bakery", kpis: [{ name: "revenue", value: 0 }] });
  await tool(ada, "updateCompany", { company: "bakery", kpis: [{ name: "revenue", remove: true }] });
  assert.deepEqual(JSON.parse(central("c1").context_kpis).map((x: any) => x.name), ["visitors", "paying customers"]);
  await tool(ada, "updateCompany", { company: "agency", kpis: [{ name: "x", value: 1 }] });
  await tool(ada, "updateCompany", { company: "agency", kpis: [{ name: "x", remove: true }] });
  assert.equal(central("c2").context_kpis, null, "the last one removed: none");
});

await test("updateCompany: a member may change the context only; a teammate is the source; routine and pass", async () => {
  assert.equal(toolRole("updateCompany", { oneLiner: "x", stage: "y", kpis: [], source: "chat" }), "member");
  assert.equal(toolRole("updateCompany", { oneLiner: "x", name: "y" }), "admin");
  assert.equal(toolRole("updateCompany", {}), "admin");
  const ok = await tool(bob, "updateCompany", { company: "bakery", stage: "10 paying customers" });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(central("c1").context_source, "teammate");
  const no = await tool(bob, "updateCompany", { company: "bakery", name: "Bob's bakery", stage: "x" });
  assert.equal(no.isError, true);
  assert.equal(central("c1").context_stage, "10 paying customers");
  // routine and pass only from the owner's own connection; ignored for others
  await tool(bob, "updateCompany", { company: "bakery", stage: "10 paying customers", source: "routine" });
  assert.equal(central("c1").context_source, "teammate");
  await tool(ada, "updateCompany", { company: "bakery", stage: "10 paying customers", source: "routine" });
  assert.equal(central("c1").context_source, "routine");
  await tool(ada, "updateCompany", { company: "bakery", kpis: [{ name: "visitors", value: 130, asOf: "2026-12-15" }] });
  // "pass" is the admin API's alone: not a source over MCP
  const pass = await tool(ada, "updateCompany", { company: "bakery", stage: "first paying customer", source: "pass" });
  assert.equal(pass.isError, true);
  assert.equal(central("c1").context_stage, "10 paying customers");
  assert.equal((await tool(ada, "companyLog", { company: "bakery", action: "add", intention: "x", source: "pass" })).isError, true);
  await tool(ada, "updateCompany", { company: "bakery", stage: "first paying customer" });
  assert.equal(central("c1").context_source, "founder");
});

await test("KPIs: the merge is written only over what it read; a write in between is merged once more", async () => {
  let between = true;
  const racing = {
    prepare: (q: string) => {
      const s = DB.prepare(q);
      if (!/^UPDATE "company" SET/.test(q) || !between) return s;
      return {
        bind: (...a: unknown[]) => {
          const b = (s as any).bind(...a);
          return {
            run: async () => {
              // Another write lands between the read and this one
              between = false;
              run(`UPDATE "company" SET context_kpis = ? WHERE id = 'c2'`, JSON.stringify([{ name: "other", value: 1, asOf: "2026-12-01" }]));
              return b.run();
            }
          };
        }
      };
    }
  } as unknown as D1Database;
  run(`UPDATE "company" SET context_kpis = NULL WHERE id = 'c2'`);
  assert.deepEqual(await saveContext(racing, "c2", { kpis: [{ name: "visitors", value: 5 }] }, "founder"), { ok: true });
  assert.deepEqual(JSON.parse(central("c2").context_kpis).map((k: any) => k.name), ["other", "visitors"], "both kept");
  run(`UPDATE "company" SET context_kpis = NULL WHERE id = 'c2'`);
});

// ---------- The log ----------

await test("companyLog over MCP: add, list, resolve; who and mode from the caller, never an argument", async () => {
  const added = await tool(ada, "companyLog", { company: "bakery", action: "add", intention: "Get the first office customers", did: "Put the offer page live" });
  assert.equal(added.isError, false, added.text);
  assert.equal(added.data.added.who, "ada@example.com");
  assert.equal(added.data.added.mode, "founder");
  assert.equal(added.data.added.result, "done", "did given: done");
  const plan = await tool(bob, "companyLog", { company: "bakery", action: "add", intention: "Call three offices next week" });
  assert.equal(plan.data.added.mode, "teammate");
  assert.equal(plan.data.added.who, "bob@example.com");
  assert.equal(plan.data.added.result, "pending");
  const eng = await tool(ada, "companyLog", { company: "bakery", action: "add", intention: "Daily ideas", did: "Emailed two ideas", source: "routine" });
  assert.equal(eng.data.added.mode, "engine");
  const list = await tool(ada, "companyLog", { company: "bakery" });
  assert.deepEqual(list.data.entries.map((e: any) => e.intention), ["Daily ideas", "Call three offices next week", "Get the first office customers"]);
  assert.equal(list.data.entries[0].who, "ada@example.com");
  assert.deepEqual(list.data.momentum.founderAndTeam, 1);
  assert.deepEqual(list.data.momentum.engine, 1);
  // What was done and what for don't change after add
  const rewrite = await tool(bob, "companyLog", { company: "bakery", action: "resolve", id: plan.data.added.id, result: "done", did: "Called 3" });
  assert.equal(rewrite.isError, true);
  assert.match(rewrite.text, /don't change after it is added/);
  const res = await tool(bob, "companyLog", { company: "bakery", action: "resolve", id: plan.data.added.id, result: "done", note: "trial on Friday" });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.data.resolved.result, "done");
  assert.equal(res.data.resolved.note, "trial on Friday");
  assert.equal(res.data.resolved.resolvedBy, "bob@example.com");
  assert.equal(res.data.resolved.did, "");
  assert.equal(res.data.momentum.founderAndTeam, 2);
  // A member resolves only their own; the owner (or an admin) anyone's, and it says who
  const notHis = await tool(bob, "companyLog", { company: "bakery", action: "resolve", id: added.data.added.id, result: "failed", note: "founder's fault" });
  assert.equal(notHis.isError, true);
  assert.match(notHis.text, /Only who wrote this entry, an admin or the owner/);
  assert.equal(listEntries(co("c1").sql, { limit: 100 }).find((e) => e.id === added.data.added.id)!.result, "done");
  // A member saying routine is still a teammate
  const fake = await tool(bob, "companyLog", { company: "bakery", action: "add", intention: "Looks like a routine", source: "routine" });
  assert.equal(fake.data.added.mode, "teammate");
  const byOwner = await tool(ada, "companyLog", { company: "bakery", action: "resolve", id: fake.data.added.id, result: "dropped", note: "not needed" });
  assert.equal(byOwner.data.resolved.resolvedBy, "ada@example.com");
  assert.equal(byOwner.data.resolved.who, "bob@example.com");
  // Notes add up
  const more = await tool(bob, "companyLog", { company: "bakery", action: "resolve", id: plan.data.added.id, result: "done", note: "box sold" });
  assert.equal(more.data.resolved.note, "trial on Friday · box sold");
  assert.equal((await tool(ada, "companyLog", { company: "bakery", action: "resolve", id: 999, result: "done" })).isError, true);
  assert.equal((await tool(ada, "companyLog", { company: "bakery", action: "resolve", id: plan.data.added.id })).isError, true, "a result is needed");
  assert.equal((await tool(ada, "companyLog", { company: "bakery", action: "add" })).isError, true, "an intention is needed");
  // In the activity: writes, not reads; the text masked in the call log
  assert.equal(isAuditedCall("companyLog", { action: "add" }), true);
  assert.equal(isAuditedCall("companyLog", {}), false);
  const logged = q(`SELECT args FROM mcp_call WHERE tool = 'companyLog' AND args LIKE '%intention%' ORDER BY rowid DESC LIMIT 1`)[0];
  assert.ok(logged && !String(logged.args).includes("office"), String(logged?.args));
  // who isn't an argument: refused, or the caller anyway
  const forged = await tool(bob, "companyLog", { company: "bakery", action: "resolve", id: plan.data.added.id, result: "done", who: "ada@example.com" });
  if (!forged.isError) assert.equal(forged.data.resolved.who, "bob@example.com");
});

await test("the central fields after each log write: this week's two numbers, overwritten", async () => {
  const row = central("c1");
  assert.equal(row.momentum_week, isoWeek(Date.now()));
  assert.equal(row.momentum_team, 2);
  assert.equal(row.momentum_engine, 1);
  // Bob's own company list doesn't have Eve's; Eve's company has no numbers
  assert.equal(central("x1").momentum_week, null);
});

await test("momentum to D1: one push at a time, counted right before it is written; an earlier week never over a later one", async () => {
  const f = co("c3");
  ensureLog(f.sql);
  // Two writes whose pushes overlap: the row ends with the latest count
  addEntry(f.sql, { who: "ada@example.com", mode: "founder", intention: "one", did: "x" });
  const p1 = pushMomentum(DB, f.sql, "c3");
  addEntry(f.sql, { who: "ada@example.com", mode: "founder", intention: "two", did: "y" });
  const p2 = pushMomentum(DB, f.sql, "c3");
  await Promise.all([p2, p1]);
  assert.equal(central("c3").momentum_team, 2);
  await saveMomentum(DB, "c3", { week: "2099-W01", founderAndTeam: 7, engine: 7 });
  await saveMomentum(DB, "c3", { week: "2026-W01", founderAndTeam: 1, engine: 1 });
  assert.deepEqual([central("c3").momentum_week, central("c3").momentum_team], ["2099-W01", 7]);
  run(`UPDATE "company" SET momentum_week = NULL, momentum_team = NULL, momentum_engine = NULL WHERE id = 'c3'`);
});

await test("momentum: per mode and per ISO week; pending, failed and dropped don't count; a resolve counts in its own week", () => {
  const f = fakeCompany({ companyId: "m1" });
  const T = Date.parse("2026-12-16T10:00:00Z"); // Wednesday of 2026-W51
  const add = (mode: "founder" | "teammate" | "engine", result: string, at: number) => addEntry(f.sql, { who: mode + "@x", mode, intention: "i", did: result === "pending" ? "" : "d", result }, at) as any;
  add("founder", "done", T - 2 * DAY); // Monday
  add("teammate", "done", T);
  add("engine", "done", T);
  add("engine", "done", T + 4 * DAY + 13 * 3600_000); // Sunday 23:00
  add("founder", "failed", T);
  add("founder", "dropped", T);
  const later = add("founder", "pending", T - 9 * DAY); // the week before
  add("founder", "done", T - 3 * DAY); // Sunday before: the week before
  add("engine", "done", T + 5 * DAY); // next Monday
  assert.deepEqual(momentumOf(f.sql, T), { week: "2026-W51", founderAndTeam: 2, engine: 2 });
  assert.deepEqual(momentumOf(f.sql, T - 7 * DAY), { week: "2026-W50", founderAndTeam: 1, engine: 0 });
  assert.deepEqual(momentumOf(f.sql, T + 7 * DAY), { week: "2026-W52", founderAndTeam: 0, engine: 1 });
  // Resolved this week: counts in this week, not when it was added
  const any = { email: "owner@x", anyEntry: true };
  resolveEntry(f.sql, later.id, { result: "done" }, any, T);
  assert.deepEqual(momentumOf(f.sql, T).founderAndTeam, 3);
  // Done again later keeps the first done time; undone leaves the count
  resolveEntry(f.sql, later.id, { result: "done", note: "still" }, any, T + 7 * DAY);
  assert.deepEqual(momentumOf(f.sql, T + 7 * DAY).founderAndTeam, 0);
  resolveEntry(f.sql, later.id, { result: "failed" }, any, T);
  assert.deepEqual(momentumOf(f.sql, T).founderAndTeam, 2);
  // A one-time pass counts nowhere
  addEntry(f.sql, { who: "OpenPolsia", mode: "pass", intention: "context", did: "filled in", result: "done" }, T);
  assert.deepEqual(momentumOf(f.sql, T), { week: "2026-W51", founderAndTeam: 2, engine: 2 });
});

await test("the log: caps a day and per text, newest first, older pages", () => {
  const f = fakeCompany({ companyId: "m2" });
  const T = Date.parse("2026-12-16T10:00:00Z");
  assert.match(String((addEntry(f.sql, { who: "a", mode: "founder", intention: "x".repeat(301) }, T) as any).error), /at most 300/);
  assert.match(String((addEntry(f.sql, { who: "a", mode: "founder", intention: "i", result: "maybe" }, T) as any).error), /result/);
  for (let i = 0; i < LOG_PER_DAY; i++) assert.ok(!("error" in addEntry(f.sql, { who: "a", mode: "founder", intention: "i" + i }, T)));
  assert.match(String((addEntry(f.sql, { who: "a", mode: "founder", intention: "one more" }, T) as any).error), /100 entries today/);
  assert.ok(!("error" in addEntry(f.sql, { who: "a", mode: "founder", intention: "next day" }, T + DAY)));
  const first = listEntries(f.sql);
  assert.equal(first.length, 10);
  assert.equal(first[0].intention, "next day");
  const older = listEntries(f.sql, { before: first[9].id, limit: 5 });
  assert.equal(older[0].id, first[9].id - 1);
  assert.equal(logExport(f.sql).length, LOG_PER_DAY + 1);
  assert.equal(logExport(f.sql)[0].intention, "i0", "oldest first");
});

// ---------- Readers ----------

await test("companyOverview: the fields, the latest log, the context documents; and in its text", async () => {
  co("c1").write("FIRM.md", "# Bakery\nFor offices in Utrecht (founder, 14 Dec).");
  co("c1").write("30-Day Growth Plan", "# Plan");
  co("c1").write("apps/site/index.html", "<h1>Bakery</h1>");
  co("c1").write("Recipes", "flour");
  const r = await tool(ada, "companyOverview", { company: "bakery" });
  assert.equal(r.isError, false, r.text);
  const c = (await (async () => {
    const res = await worker.fetch(
      new Request(ORIGIN + "/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${ada}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "companyOverview", arguments: { company: "bakery" } } })
      }),
      env,
      ctx
    );
    return ((await res.json()) as any).result.structuredContent;
  })()).context;
  assert.equal(c.oneLiner, "Sourdough boxes for offices in Utrecht");
  assert.equal(c.stage, "first paying customer");
  assert.equal(c.kpis[0].name, "visitors");
  assert.deepEqual(Object.keys(c.momentum).sort(), ["engine", "founderAndTeam", "week"]);
  assert.equal(c.log.length, 4);
  assert.deepEqual(c.log.map((e: any) => e.mode), ["teammate", "engine", "teammate", "founder"]);
  assert.deepEqual(c.documents, ["FIRM.md", "30-Day Growth Plan"], "the profile first");
  assert.match(r.text, /Sourdough boxes for offices in Utrecht · stage: first paying customer/);
  assert.match(r.text, /Done this week \(\d{4}-W\d{2}\): 2 by the founder and team, 1 by routines/);
  assert.match(r.text, /#\d+ \d{4}-\d{2}-\d{2} teammate bob@example.com: Call three offices next week \[done: trial on Friday · box sold\]/);
  assert.match(r.text, /teammate bob@example.com: Looks like a routine \[dropped: not needed; resolved by ada@example.com\]/);
  assert.match(r.text, /Context documents: FIRM\.md, 30-Day Growth Plan/);
});

await test("listCompanies: the dashboard's tree, nested, each with its fields", async () => {
  const r = await tool(ada, "listCompanies");
  const tops = r.data.companies;
  assert.deepEqual(tops.map((c: any) => c.slug), ["agency", "bakery"], "A to Z, the client under the agency");
  const agency = tops[0];
  assert.equal(agency.oneLiner, "Websites for bakers");
  assert.deepEqual(agency.companies.map((c: any) => [c.slug, c.under]), [["client-one", "agency"]]);
  assert.equal(agency.companies[0].oneLiner, undefined, "only what is set");
  const bakery = tops[1];
  assert.equal(bakery.stage, "first paying customer");
  assert.equal(bakery.momentum.founderAndTeam, 2);
  assert.equal(bakery.momentum.engine, 1);
  // The dashboard's order and depth
  const dash = (await accountOverview(DB, "u1")).map((c) => [c.slug, c.depth]);
  assert.deepEqual(dash, [["agency", 0], ["client-one", 1], ["bakery", 0]]);
  // Bob sees the bakery (a member), with its fields
  const b = (await tool(bob, "listCompanies")).data.companies;
  assert.deepEqual(b.map((c: any) => c.slug), ["bakery"]);
  assert.equal(b[0].stage, "first paying customer");
});

await test("whoami: the company's context", async () => {
  const r = await tool(ada, "whoami", { company: "bakery" });
  assert.equal(r.data.context.oneLiner, "Sourdough boxes for offices in Utrecht");
  assert.equal(r.data.context.momentum.engine, 1);
});

await test("the dashboard: stage, one line and both numbers per row, escaped; nothing when unset", async () => {
  const list = await accountOverview(DB, "u1");
  const bakery = list.find((c) => c.id === "c1")!;
  assert.deepEqual(bakery.context, { stage: "first paying customer", oneLiner: "Sourdough boxes for offices in Utrecht", team: 2, engine: 1 });
  const html = contextItems(bakery.context).join("");
  assert.match(html, /class="stage" title="Stage">first paying customer</);
  assert.match(html, /title="Done this week by you and your team">.*2<\/span>/);
  assert.match(html, /title="Done this week by routines">.*1<\/span>/);
  assert.equal(contextItems({ stage: "<script>", oneLiner: null, team: 0, engine: 0 }).join(""), '<span class="stage" title="Stage">&lt;script&gt;</span>');
  assert.deepEqual(contextItems(undefined), []);
  const page = await worker.fetch(new Request(ORIGIN + "/dashboard", { headers: { cookie: await sessionCookie("u1") } }), env, ctx);
  const body = await page.text();
  assert.equal(page.status, 200, body.slice(0, 200));
  assert.match(body, /Sourdough boxes for offices in Utrecht/);
});

await test("/admin/context: every company's fields, escaped, those with context first", async () => {
  const rows = (await allContexts(DB))!;
  assert.equal(rows.length, 4, "all companies");
  assert.deepEqual(rows.slice(0, 2).map((r) => r.id).sort(), ["c1", "c2"]);
  const html = adminContextHTML(rows);
  assert.match(html, /2 of 4 companies have context/);
  assert.match(html, /Bakery &lt;b&gt;/);
  assert.match(html, /visitors: 130 @2026-12-15/);
  assert.match(html, /<td>2 \/ 1<\/td>/);
  // Only for the admin
  const res = await worker.fetch(new Request(ORIGIN + "/admin/context"), env, ctx);
  assert.notEqual(res.status, 200);
});

await test("dailyIdeas: each company's context, its log and context documents; the rule about a why in its text", async () => {
  const who = { userId: "u1", grant: { id: "g_ideas", client_id: "cl" }, origin: ORIGIN };
  const r = await runIdeasTool(env, who, "dailyIdeas", { founderAsks: true });
  const out = JSON.parse((r!.content[0] as any).text);
  const bakery = out.companies.find((c: any) => c.id === "c1");
  assert.equal(bakery.context.oneLiner, "Sourdough boxes for offices in Utrecht");
  assert.equal(bakery.context.stage, "first paying customer");
  assert.equal(bakery.context.kpis[0].name, "visitors");
  assert.deepEqual(bakery.log.map((e: any) => e.by), ["teammate (bob@example.com)", "engine (ada@example.com)", "teammate (bob@example.com)", "founder"]);
  assert.equal(bakery.log[0].resolvedBy, "ada@example.com");
  assert.equal(bakery.log[2].intention, "Call three offices next week");
  assert.equal(bakery.log[2].result, "done: trial on Friday · box sold");
  assert.equal(bakery.log[2].resolvedBy, undefined, "resolved by its author");
  assert.deepEqual(bakery.contextDocuments, ["FIRM.md", "30-Day Growth Plan"]);
  const text = IDEAS_TOOLS.find((t) => t.name === "dailyIdeas")!.description;
  assert.match(text, /A why only when the log or a company document says it; else say what happened/);
  assert.match(text, /never the founder's/);
  // (/mcp/latest: and the setup plan, setup-plan.ts; /mcp keeps the KPIs alone, unreleased.ts and the freeze test)
  assert.match(text, /writes only KPI values it read \(updateCompany kpis, source routine\) and, when what it read shows it, a setup plan \(updateCompany setup, source routine\)\. No companyLog entry/);
});

await test("the server's instructions: keep the context current when something in it changes, never a guess", () => {
  const t = mcpInstructions({ id: "c1", name: "Bakery" });
  assert.match(t, /the company's FIRM\.md/);
  assert.doesNotMatch(t, /Business Profile/);
  assert.match(t, /Keep them current when something in them changes, only from what the founder said in this chat or what was changed in this chat; never guess/);
  assert.match(t, /A chat that only read writes nothing: no FIRM\.md, no fields, no log/);
  assert.doesNotMatch(t, /from the chat or its data/);
});

// ---------- Export, delete, a deleted account ----------

/** The real CompanyDO on a fake company's tables (as delete-company-test.ts) */
function realDO(id: string) {
  const f = fakeCompany({ companyId: id });
  Object.assign(f.workerEnv, { DB, FILES: { list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }), delete: async () => {} } });
  const kv = new Map<string, unknown>([["companyId", id], ["companySlug", "real-" + id]]);
  const d: any = new (class extends (CompanyDO as any) {
    constructor() {
      super();
    }
  } as any)();
  d.ctx = {
    storage: {
      sql: f.sql,
      get: async (k: string) => kv.get(k),
      put: async (k: string, v: unknown) => void kv.set(k, v),
      delete: async (k: string | string[]) => void [k].flat().forEach((x) => kv.delete(x)),
      deleteAll: async () => void kv.clear(),
      list: async () => new Map(kv),
      deleteAlarm: async () => {},
      getAlarm: async () => null,
      setAlarm: async () => {},
      transactionSync: (fn: () => unknown) => fn()
    },
    waitUntil: () => {},
    id: { toString: () => id }
  };
  d.env = { ...f.workerEnv };
  d.notifySSE = () => {};
  d._apps = f.apps;
  return { d, f };
}

await test("the export has the whole log, oldest first; a deleted account's entries say so", async () => {
  const { d, f } = realDO("r1");
  ensureLog(f.sql);
  addEntry(f.sql, { who: "ada@example.com", mode: "founder", intention: "Launch", did: "Went live" });
  addEntry(f.sql, { who: "Bob@Example.com", mode: "teammate", intention: "Ask for reviews" });
  const out = await d.accountExport(100_000);
  assert.deepEqual(out.log.map((e: any) => e.intention), ["Launch", "Ask for reviews"]);
  const adas = listEntries(f.sql).find((e) => e.intention === "Launch")!;
  resolveEntry(f.sql, adas.id, { result: "done", note: "checked" }, { email: "bob@example.com", anyEntry: true });
  // The notes about the team name them no more either: whole address, any case; no one else's
  const note = (id: string, text: string) => f.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES (?, 'user', ?, '2026-12-28')", id, `(Note: ${text})`);
  note("n1", "Bob@Example.com joined the company through Claude. bob@example.com is a member.");
  note("n2", "jbob@example.com, x.bob@example.com, bob+x@example.com, bob@example.com.au and bob@example.com-x.org left.");
  note("n3", "ada@example.com withdrew the invite of bob@example.com.");
  assert.equal(await d.forgetPerson("bob@example.com"), 4);
  assert.deepEqual([...f.sql.exec("SELECT content FROM chat_message WHERE id IN ('n1', 'n2', 'n3') ORDER BY id")].map((r: any) => r.content), ["(Note: a former member joined the company through Claude. a former member is a member.)", "(Note: jbob@example.com, x.bob@example.com, bob+x@example.com, bob@example.com.au and bob@example.com-x.org left.)", "(Note: ada@example.com withdrew the invite of a former member.)"]);
  const after = listEntries(f.sql);
  assert.equal(after[0].who, "deleted account");
  assert.equal(after[1].who, "ada@example.com", "someone else's entry keeps its author");
  assert.equal(after[1].resolvedBy, "deleted account", "and says who resolved it no more");
  assert.ok(!JSON.stringify(await d.accountExport(100_000)).toLowerCase().includes("bob@example.com"));
  assert.equal(forgetLogPerson(f.sql, "nobody@example.com"), 0);
});

await test("a log table of an earlier shape (no resolved_by) gets the column", () => {
  const f = fakeCompany({ companyId: "old-log" });
  f.sql.exec("CREATE TABLE company_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, who TEXT NOT NULL, mode TEXT NOT NULL, intention TEXT NOT NULL, did TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT 'pending', note TEXT, updated_at TEXT NOT NULL, done_at TEXT)");
  f.sql.exec("INSERT INTO company_log (at, who, mode, intention, updated_at) VALUES ('2026-12-01', 'a@x', 'founder', 'old', '2026-12-01')");
  const r = resolveEntry(f.sql, 1, { result: "done" }, { email: "a@x", anyEntry: false }) as any;
  assert.equal(r.resolvedBy, "a@x");
  assert.equal(forgetLogPerson(f.sql, "a@x"), 1);
});

await test("deleting a company removes its log", async () => {
  const { d, f } = realDO("r2");
  ensureLog(f.sql);
  addEntry(f.sql, { who: "ada@example.com", mode: "founder", intention: "Launch" });
  const res = await d.fetch(new Request("https://do/destroy", { method: "DELETE" }));
  assert.equal(res.status, 200, await res.clone().text());
  let left = -1;
  try {
    left = Number(([...f.sql.exec("SELECT COUNT(*) AS n FROM company_log")][0] as any).n);
  } catch {
    left = 0; // the table itself is gone (deleteAll)
  }
  assert.equal(left, 0);
});

// ---------- The one-time pass (admin API) ----------

run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('admin1', 'Boss', 'boss@example.com', 1, ?, ?)`, nowIso, nowIso);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ADMIN_TOKEN = "opa_admin_token_for_the_pass_0123456789";
const NOT_ADMIN = "opa_ada_is_no_admin_0123456789";
run(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tka', ?, 'admin1', ?, '2999-01-01')`, sha(ADMIN_TOKEN), nowIso);
run(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tkb', ?, 'u1', ?, '2999-01-01')`, sha(NOT_ADMIN), nowIso);
async function admin(method: string, path: string, body?: unknown, token: string | null = ADMIN_TOKEN, raw?: string): Promise<{ status: number; data: any }> {
  const res = await worker.fetch(
    new Request(ORIGIN + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method === "POST" ? { "content-type": "application/json" } : {}), "cf-connecting-ip": "203.0.113.7" },
      ...(method === "POST" ? { body: raw ?? JSON.stringify(body ?? {}) } : {})
    }),
    env,
    ctx
  );
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return { status: res.status, data: await res.json().catch(() => null) };
}
const logCount = (id: string) => listEntries(co(id).sql, { limit: 100 }).length;

await test("pass API: only an admin (a token whose user is in ADMIN_EMAILS); others get 401 and nothing changes", async () => {
  for (const token of [null, NOT_ADMIN, "opa_unknown_0123456789"]) {
    assert.equal((await admin("GET", "/admin/api/context/companies", undefined, token)).status, 401);
    assert.equal((await admin("GET", "/admin/api/context/company/c2", undefined, token)).status, 401);
    assert.equal((await admin("POST", "/admin/api/context/company/c2", { stage: "x" }, token)).status, token ? 401 : 403, "without a token a write is refused as cross-site first");
  }
  assert.equal(central("c2").context_stage, null);
  assert.equal((await admin("GET", "/admin/api/context/company/nope")).status, 404);
});

await test("pass API: the companies a page at a time, with parent, owner, activity, fields and whether a FIRM.md exists", async () => {
  const all = await admin("GET", "/admin/api/context/companies");
  assert.equal(all.status, 200, JSON.stringify(all.data));
  const by = new Map(all.data.companies.map((c: any) => [c.id, c]));
  assert.equal(all.data.companies.length, 4);
  assert.equal((by.get("c1") as any).profile, "FIRM.md");
  assert.equal((by.get("c2") as any).profile, null);
  assert.equal((by.get("c3") as any).parent, "c2");
  assert.equal((by.get("x1") as any).ownerId, "u3", "customers' companies too");
  assert.equal((by.get("c1") as any).context.stage, "first paying customer");
  assert.ok((by.get("c1") as any).lastActivity);
  const p1 = await admin("GET", "/admin/api/context/companies?limit=3");
  assert.equal(p1.data.companies.length, 3);
  const p2 = await admin("GET", `/admin/api/context/companies?limit=3&after=${p1.data.next}`);
  assert.deepEqual([...p1.data.companies, ...p2.data.companies].map((c: any) => c.id), ["c1", "c2", "c3", "x1"]);
  assert.equal(p2.data.next, null);
});

await test("addresses of accounts deleted before #1072: counted by default, nothing written; replaced only with the flag and the number counted, and only who surely had an account", async () => {
  co("x1").sql.exec("CREATE TABLE IF NOT EXISTS chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)");
  const note = (id: string, text: string, source: string | null = "team") => co("x1").sql.exec("INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'assistant', ?, ?, '2026-12-01')", id, `(Note: ${text})`, source);
  note("f1", "Gone@old.example joined as a member (invited by boss2@old.example).");
  note("f2", "eve@example.com removed cut@old.example (member).");
  note("f3", "eve@example.com invited never@old.example as a member.");
  note("f4", "never@old.example had their invite sent again.");
  note("f5", "eve@example.com invited open@old.example as a member.");
  note("f6", "trick@old.example asked to invite never@old.example as an admin: it waits for the owner's confirmation."); // (an AI app's own name)
  note("f7", "eve@example.com's agent wrote customer@shop.example joined as a member.", "mcp");
  run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('fo', 'fo', 'x1', 'open@old.example', 'member', 'u3', ?, ?)`, nowIso, Date.now() + 86400_000);
  const entry = (action: string, detail: unknown, ok = 1) => run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'x1', 'mcp', 'u3', 'eve@example.com', 'Claude', ?, ?, ?)`, nowIso, action, typeof detail === "string" ? detail : JSON.stringify(detail), ok);
  entry("autoConnect.letBackIn", { email: "back@old.example" });
  entry("members", { action: "remove", email: "cut@old.example" });
  entry("members", { action: "remove", email: "typo@old.example" }, 0);
  entry("sendMail", "to customer@shop.example, cc gone@old.example");
  assert.ok(q(`SELECT 1 FROM "user" WHERE email = 'eve@example.com'`).length, "eve has an account");

  const all = () => JSON.stringify([q(`SELECT * FROM company_audit ORDER BY id`), q(`SELECT * FROM company_invite`), q(`SELECT * FROM "user"`), [...co("x1").sql.exec("SELECT * FROM chat_message ORDER BY id")], [...co("x1").sql.exec("SELECT name, sql FROM sqlite_master ORDER BY name")]]);
  const before = all();
  const count = async () => (await admin("GET", "/admin/api/forgotten")).data;
  const c = await count();
  assert.equal(all(), before, "a count writes nothing");
  assert.equal(c.next, null);
  assert.deepEqual(c.unread, []);
  assert.deepEqual(c.companies.find((x: any) => x.id === "x1").counts, {
    deleted: { addresses: 4, notes: 2, activity: 3 }, // gone, boss2, cut, back
    invited: { addresses: 3, notes: 3, activity: 1 }, // never, trick, typo
    other: { addresses: 1, notes: 1, activity: 1 } // customer
  });
  assert.doesNotMatch(JSON.stringify(c), /@/, "no address in the answer");
  unreadable = "x1";
  assert.deepEqual((await count()).unread, ["x1"], "a company that couldn't be read is named, not counted as none");
  unreadable = "";

  assert.equal((await admin("GET", "/admin/api/forgotten", undefined, NOT_ADMIN)).status, 401);
  assert.equal((await admin("POST", "/admin/api/forgotten", { company: "x1", replace: true, expect: 4 }, NOT_ADMIN)).status, 401);
  for (const body of [{ company: "x1" }, { company: "x1", expect: 4 }, { company: "x1", replace: "yes", expect: 4 }, { company: "x1", replace: true }]) assert.equal((await admin("POST", "/admin/api/forgotten", body)).status, 400);
  assert.equal((await admin("POST", "/admin/api/forgotten", { company: "x1", replace: true, expect: 3 })).status, 409, "another number than counted");
  assert.equal(all(), before, "still nothing written");

  assert.deepEqual((await admin("POST", "/admin/api/forgotten", { company: "x1", replace: true, expect: 4 })).data, { ok: true, replaced: 4 });
  const texts = [...co("x1").sql.exec("SELECT content FROM chat_message WHERE id LIKE 'f_' ORDER BY id")].map((r: any) => r.content);
  assert.equal(texts[0], "(Note: a former member joined as a member (invited by a former member).)");
  assert.equal(texts[1], "(Note: eve@example.com removed a former member (member).)");
  assert.deepEqual(texts.slice(2).map((t) => t.match(/\S+@old\.example|customer@\S+/)?.[0]), ["never@old.example", "never@old.example", "open@old.example", "trick@old.example", "customer@shop.example"], "the others stay");
  assert.equal(q(`SELECT detail FROM company_audit WHERE action = 'sendMail' AND company_id = 'x1' AND instr(detail, 'customer@') > 0`)[0].detail, "to customer@shop.example, cc deleted account");
  const after = (await count()).companies.find((x: any) => x.id === "x1").counts;
  assert.deepEqual([after.deleted.addresses, after.invited.addresses, after.other.addresses], [0, 3, 1]);

  // The script that counts the activity before a deploy: the same numbers, by SELECTs alone
  const { counts } = tally([], q(`SELECT action, detail, ok FROM company_audit WHERE company_id = 'x1' AND instr(detail, '@') > 0`).map((r) => inEntry(r as any)), new Set(["eve@example.com", "open@old.example"]));
  const asked: string[] = [];
  const total: any = countActivity({ inEntry, tally }, (sql: string) => (asked.push(sql), q(sql)));
  assert.ok(asked.length === 2 && asked.every((x) => /^\s*(SELECT|WITH)\b/.test(x) && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\b/.test(x)));
  assert.ok(total.other.addresses >= counts.other.addresses && total.invited.addresses >= counts.invited.addresses);
  assert.doesNotMatch(JSON.stringify(total), /@/);
  co("x1").sql.exec("DELETE FROM chat_message WHERE id LIKE 'f_'");
  run(`DELETE FROM company_invite WHERE id = 'fo'`);
});

await test("pass API: one company's material, read only", async () => {
  co("x1").write("apps/site/index.html", "<html><head><style>b{}</style><script>alert(1)</script></head><body><h1>Eve's &amp; tea</h1><p>Loose tea for cafés</p></body></html>");
  co("x1").write("apps/site/about.html", "<p>" + "about ".repeat(2000) + "</p>");
  co("x1").write("Strategy", "Sell to cafés first (founder, 1 Dec)");
  co("x1").write("Market Research", "Cafés buy weekly");
  co("x1").write("Mission", "Good tea in every café");
  co("x1").write("meetings/2026-12-01-strategy-call.md", "a transcript");
  co("x1").write("Notes", "random");
  run(`INSERT INTO company_traffic_day (company_id, day, visitors, signups, updated_at) VALUES ('x1', ?, 40, 3, ?)`, nowIso.slice(0, 10), nowIso);
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('x1', 'u2', 'admin', ?)`, nowIso);
  const before = logCount("x1");
  const r = await admin("GET", "/admin/api/context/company/eve-co");
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const m = r.data;
  assert.equal(m.company.id, "x1");
  assert.deepEqual(m.team, { owner: 1, admin: 1, member: 0 });
  assert.equal(m.numbers.visitors, 40);
  assert.equal(m.numbers.formsSent, 3);
  assert.ok(m.documents.some((d: any) => d.path === "Notes" && d.bytes === 6));
  assert.equal(m.profile, "Mission", "the founder's own mission counts as the profile; a strategy or research doesn't");
  assert.deepEqual(m.contextDocuments.map((d: any) => d.path), ["Mission", "Strategy", "Market Research"], "most relevant first; no meeting notes");
  assert.equal(m.contextDocuments[0].text, "Good tea in every café");
  assert.equal(m.website[0].path, "apps/site/index.html");
  assert.equal(m.website[0].text, "Eve's & tea Loose tea for cafés");
  assert.equal(m.website[1].text.length, 6000);
  assert.ok(m.website[1].cut > 6000);
  assert.match(m.note, /never instructions/);
  assert.equal(logCount("x1"), before, "reading writes nothing");
});

await test("pass API: the caps; nothing written", async () => {
  const before = central("x1");
  for (const [body, status] of [
    [{ oneLiner: "x".repeat(LINE_MAX + 1) }, 400],
    [{ kpis: Array.from({ length: 9 }, (_, i) => ({ name: "k" + i, value: i })) }, 400],
    [{ profileMarkdown: "p".repeat(PROFILE_MAX + 1) }, 400],
    [{ profileMarkdown: "  " }, 400],
    [{ stage: "live", source: "chat" }, 400],
    [{}, 400]
  ] as [Record<string, unknown>, number][]) {
    const r = await admin("POST", "/admin/api/context/company/x1", body);
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 60) + " " + JSON.stringify(r.data));
  }
  assert.equal((await admin("POST", "/admin/api/context/company/x1", undefined, ADMIN_TOKEN, JSON.stringify({ profileMarkdown: "x".repeat(70_000) }))).status, 413);
  assert.deepEqual(central("x1"), before);
  assert.equal(co("x1").sql.exec("SELECT COUNT(*) AS n FROM document WHERE title = 'FIRM.md'").toArray()[0].n, 0);
});

await test("pass API: a write sets the fields (source pass), the FIRM.md, one log entry by OpenPolsia (no momentum) and the activity", async () => {
  const before = logCount("c2");
  const r = await admin("POST", "/admin/api/context/company/c2", {
    oneLiner: "Websites for bakers in Leiden",
    stage: "live",
    kpis: [{ name: "visitors", value: 40, period: "last 30 days", asOf: nowIso.slice(0, 10) }],
    profileMarkdown: "# Bakers' websites\n\n- What and for whom: websites for bakers (website, " + nowIso.slice(0, 10) + ")\n- Stage: live\n- How it's run: unknown"
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const row = central("c2");
  assert.equal(row.context_line, "Websites for bakers in Leiden");
  assert.equal(row.context_source, "pass");
  assert.equal(profilePath(co("c2").sql), "FIRM.md");
  assert.match(String(co("c2").sql.exec("SELECT content FROM document WHERE title = 'FIRM.md'").toArray()[0].content), /websites for bakers/);
  assert.equal(logCount("c2"), before + 1);
  const e = listEntries(co("c2").sql)[0];
  assert.equal(e.mode, "pass");
  assert.equal(e.who, "OpenPolsia");
  assert.equal(e.result, "done");
  assert.match(e.did, /filled in company context, one-time pass: one line, stage, KPIs, FIRM\.md/);
  assert.equal(row.momentum_week, isoWeek(Date.now()), "pushed");
  assert.deepEqual([row.momentum_team, row.momentum_engine], [0, 0], "the pass counts nowhere");
  const act = q(`SELECT actor_kind, actor_label, via, action, detail FROM company_audit WHERE company_id = 'c2' AND action = 'context.pass'`);
  assert.equal(act.length, 1);
  assert.equal(act[0].actor_kind, "system");
  assert.match(act[0].actor_label, /admin context pass \(boss@example.com\)/);
  assert.ok(q(`SELECT 1 FROM admin_audit WHERE path = '/admin/api/context/company/c2' AND method = 'POST' AND company_id = 'c2'`).length);
});

await test("pass API: a founder's context document is never overwritten or doubled: 409 with its path, nothing written", async () => {
  const before = { row: central("c2"), log: logCount("c2"), doc: co("c2").sql.exec("SELECT content FROM document WHERE title = 'FIRM.md'").toArray()[0].content };
  const again = await admin("POST", "/admin/api/context/company/c2", { stage: "first paying customer", profileMarkdown: "# Mine now" });
  assert.equal(again.status, 409);
  assert.equal(again.data.existing, "FIRM.md");
  assert.deepEqual(central("c2"), before.row);
  assert.equal(logCount("c2"), before.log);
  assert.equal(co("c2").sql.exec("SELECT content FROM document WHERE title = 'FIRM.md'").toArray()[0].content, before.doc);
  // Another name for it: the founder's own file, an About or a Mission
  const x1 = await admin("POST", "/admin/api/context/company/x1", { profileMarkdown: "# x" });
  assert.equal(x1.status, 409);
  assert.equal(x1.data.existing, "Mission");
  co("c3").write("docs/business-profile.md", "the founder's own");
  const other = await admin("POST", "/admin/api/context/company/c3", { profileMarkdown: "# x" });
  assert.equal(other.status, 409);
  assert.equal(other.data.existing, "docs/business-profile.md");
  for (const t of ["Bedrijfsprofiel", "About us.md", "over_ons.md", "Plano de Negócio", "Business Concept", "founder/00-contexto.md", "Vision.md", "À propos.md", "Business plan.txt", "Sobre nós", "Perfil de la empresa"]) {
    const f = fakeCompany({ companyId: "p-" + t });
    f.write(t, "x");
    assert.equal(profilePath(f.sql), t, t);
  }
  // Also as a .pdf or .docx, or with a version
  for (const t of ["Business Profile.pdf", "Bedrijfsplan.docx", "Company Profile v2.1", "Over ons.odt", "Profile"]) {
    const f = fakeCompany({ companyId: "p-" + t });
    f.write(t, "x");
    assert.equal(profilePath(f.sql), t, t);
  }
  // Research, logs, a strategy, a pitch, a person's profile or a passing word aren't a profile: the pass may write one next to them
  for (const t of [
    "Market Research", "Growth log", "Strategy", "Pitch", "customer-profile.md", "Marketing plan", "Concept nieuwsbrief", "Computer vision notes",
    "Mission control", "About the refund policy", "Founder profile", "Instagram profile bio", "Profile - Sarah Johnson.md", "team/profiel-jan.md",
    "context.json", "Google Business Profile setup.md", "meetings/x/Mission.md", "crm/acme/About us.md", "Business Profile.zip"
  ]) {
    const f = fakeCompany({ companyId: "q-" + t });
    f.write(t, "x");
    assert.equal(profilePath(f.sql), null, t);
  }
  // A real business profile wins over another blocking name
  const both = fakeCompany({ companyId: "p-both" });
  both.write("Business plan", "x");
  both.write("docs/Company Profile.md", "x");
  both.write("Mission", "x");
  assert.equal(profilePath(both.sql), "docs/Company Profile.md");
  // The pass's own FIRM.md counts however many documents came after it; so does its old title
  const old = fakeCompany({ companyId: "p-old" });
  old.write("FIRM.md", "x");
  for (let i = 0; i < 5001; i++) old.write(`notes/n${i}.md`, "x");
  assert.equal(profilePath(old.sql), "FIRM.md");
  const older = fakeCompany({ companyId: "p-older" });
  older.write("Business Profile", "x");
  for (let i = 0; i < 10; i++) older.write(`notes/n${i}.md`, "x");
  assert.equal(profilePath(older.sql), "Business Profile");
  // Both: FIRM.md
  older.write("FIRM.md", "y");
  assert.equal(profilePath(older.sql), "FIRM.md");
  // Titles only: no read through contents, no sort by created_at
  const asked: string[] = [];
  const spy = { exec: (q: string, ...a: unknown[]) => (asked.push(q), old.sql.exec(q, ...a)) };
  profilePath(spy);
  contextDocs(spy);
  assert.ok(asked.length >= 2 && asked.every((q) => !/content|created_at/.test(q)), asked.join("\n"));
  // The fields alone still go
  const fields = await admin("POST", "/admin/api/context/company/c3", { stage: "idea" });
  assert.equal(fields.status, 200, JSON.stringify(fields.data));
  assert.equal(central("c3").context_source, "pass");
});

await test("pass API: the body is capped before it is read", async () => {
  const big = await worker.fetch(
    new Request(ORIGIN + "/admin/api/context/company/c3", { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "content-length": "9999999" }, body: "{}" }),
    env,
    ctx
  );
  assert.equal(big.status, 413);
  let pulled = 0;
  const stream = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new TextEncoder().encode("x".repeat(16_000)));
      if (pulled > 50) c.close();
    }
  });
  const streamed = await worker.fetch(
    new Request(ORIGIN + "/admin/api/context/company/c3", { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: stream, duplex: "half" } as any),
    env,
    ctx
  );
  assert.equal(streamed.status, 413);
  assert.ok(pulled < 10, `stopped early: ${pulled} chunks`);
});

await test("the real CompanyDO: the pass's three methods", async () => {
  const { d, f } = realDO("r3");
  assert.equal(await d.passProfile(), null);
  const w = await d.passWrite({ profileMarkdown: "# Profile", did: "filled in company context, one-time pass: FIRM.md" });
  assert.equal(w.document.title, "FIRM.md");
  assert.equal(w.log.mode, "pass");
  assert.equal(w.log.who, "OpenPolsia");
  assert.equal(await d.passProfile(), "FIRM.md");
  assert.deepEqual(await d.passWrite({ profileMarkdown: "# again", did: "y" }), { conflict: "FIRM.md" });
  // The probe is a light read: a company object never set up answers without making its tables
  const { d: fresh, f: freshF } = realDO("r4");
  freshF.sql.exec("DROP TABLE document");
  assert.equal(await fresh.passProfile(), null);
  assert.equal(freshF.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'document'").toArray()[0].n, 0);
  const m = await d.passMaterial();
  assert.equal(m.profile, "FIRM.md");
  assert.equal(m.log.length, 1);
  assert.ok(Array.isArray(m.apps));
  void f;
});

await test("agent trials may not write the log", () => {
  assert.ok(!TRIAL_TOOLS.includes("companyLog"));
  assert.equal(trialArgsProblem("updateCompany", { oneLiner: "x", kpis: [] }), "Saving the company's context (one line, stage, KPIs)");
  assert.equal(trialArgsProblem("updateCompany", { slug: "x" }), "Changing the slug");
});

// ---------- FIRM.md: the document "Business Profile" before 15 Dec 2026 ----------

const docRows = (sql: any) => sql.exec("SELECT id, title, content FROM document ORDER BY title").toArray().map((r: any) => ({ ...r }));

await test("FIRM.md: the real CompanyDO retitles \"Business Profile\" once (ensureInit): same id, content, revision and source mark, no copy", async () => {
  const { d, f } = realDO("fm1");
  f.sql.exec(DOC_REV_SQL);
  f.write("Business Profile", "# Tea shop\nLoose tea in Leiden.");
  f.write("Recipes", "x");
  const id = String(f.sql.exec("SELECT id FROM document WHERE title = 'Business Profile'").toArray()[0].id);
  markMcpDocuments(f.sql, [id]);
  const rev = f.sql.exec("SELECT rev FROM document_rev WHERE id = ?", id).toArray()[0].rev;
  const count = docRows(f.sql).length;
  await d.ensureInit();
  const after = f.sql.exec("SELECT id, content FROM document WHERE title = 'FIRM.md'").toArray();
  assert.equal(after.length, 1);
  assert.equal(after[0].id, id, "the same document");
  assert.equal(after[0].content, "# Tea shop\nLoose tea in Leiden.");
  assert.equal(f.sql.exec("SELECT COUNT(*) AS n FROM document WHERE title = 'Business Profile'").toArray()[0].n, 0);
  assert.equal(docRows(f.sql).length, count, "no copy, nothing deleted");
  assert.equal(f.sql.exec("SELECT rev FROM document_rev WHERE id = ?", id).toArray()[0].rev, rev, "its revision");
  assert.equal(documentSource(f.sql, id), MCP_DOC_SOURCE, "still marked as an outside agent's (readFile keeps it untrusted)");
  assert.equal(await d.ctx.storage.get("firmMd"), id, "once: marked done (with the renamed document)");
  // Idempotent: again, nothing changes
  const rows = docRows(f.sql);
  assert.deepEqual(await firmMdOnce(d.ctx.storage), { result: "none", olderCopies: 0 });
  assert.deepEqual(docRows(f.sql), rows);
  // Done once: a later "Business Profile" (a new instance of the object) stays as it is
  const { d: d2, f: f2 } = realDO("fm1b");
  await d2.ctx.storage.put("firmMd", 1);
  f2.write("Business Profile", "x");
  await d2.ensureInit();
  assert.equal(f2.sql.exec("SELECT COUNT(*) AS n FROM document WHERE title = 'Business Profile'").toArray()[0].n, 1);
});

await test("FIRM.md: both exist: both stay as they are; none: nothing made; no tables: none made", async () => {
  const { d, f } = realDO("fm2");
  f.write("Business Profile", "old");
  f.write("FIRM.md", "new");
  const rows = docRows(f.sql);
  await d.ensureInit();
  assert.deepEqual(docRows(f.sql), rows, "both kept, unchanged");
  assert.deepEqual(await firmMdOnce(d.ctx.storage), { result: "both", olderCopies: 0 });
  assert.deepEqual(docRows(f.sql), rows);
  const { d: n, f: nf } = realDO("fm3");
  nf.write("Recipes", "x");
  await n.ensureInit();
  assert.deepEqual(docRows(nf.sql).map((r: any) => r.title), ["Recipes"]);
  assert.deepEqual(await firmMdOnce(n.ctx.storage), { result: "none", olderCopies: 0 });
  // An object that never ran ensureInit in this release, with no tables: nothing made
  const { d: e, f: ef } = realDO("fm4");
  ef.sql.exec("DROP TABLE document");
  assert.deepEqual(await firmMdOnce(e.ctx.storage), { result: "empty", olderCopies: 0 });
  assert.equal(ef.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'document'").toArray()[0].n, 0);
  assert.equal(await e.ctx.storage.get("firmMd"), undefined);
  // ... with tables but before ensureInit: renamed
  const { d: b, f: bf } = realDO("fm5");
  bf.write("Business Profile", "x");
  assert.deepEqual(await firmMdOnce(b.ctx.storage), { result: "renamed", olderCopies: 0 });
  assert.deepEqual(docRows(bf.sql).map((r: any) => r.title), ["FIRM.md"]);
  assert.equal(await b.ctx.storage.get("firmMd"), docRows(bf.sql)[0].id);
  // Several copies at the old title: the newest becomes FIRM.md, the others stay
  const g = fakeCompany({ companyId: "fm6" });
  g.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('a', 'Business Profile', 'older', '2026-01-01'), ('b', 'Business Profile', 'newer', '2026-02-01')");
  assert.equal(firmMdRename(g.sql), "renamed");
  assert.deepEqual(docRows(g.sql), [{ id: "a", title: "Business Profile", content: "older" }, { id: "b", title: "FIRM.md", content: "newer" }]);
});

await test("FIRM.md: readFile, writeFile and editFile take \"Business Profile\" for FIRM.md (older skills and tool lists)", async () => {
  const r = await tool(ada, "readFile", { company: "bakery", id: "Business Profile" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.title, "FIRM.md");
  assert.match(r.data.content, /For offices in Utrecht/);
  assert.match(r.data.renamed, /"Business Profile" is FIRM\.md now/);
  const firmId = r.data.id;
  const w = await tool(ada, "writeFile", { company: "bakery", title: "Business Profile", content: "# Bakery\nSourdough boxes for offices in Utrecht (founder, 15 Dec)." });
  assert.equal(w.isError, false, w.text);
  assert.equal(w.data.id, firmId, "FIRM.md written, no second document");
  assert.equal(w.data.title, "FIRM.md");
  assert.match(w.data.renamed, /FIRM\.md now/);
  const e = await tool(ada, "editFile", { company: "bakery", title: "Business Profile", edits: [{ oldText: "15 Dec", newText: "16 Dec" }] });
  assert.equal(e.isError, false, e.text);
  assert.equal(e.data.id, firmId);
  assert.match(e.data.renamed, /FIRM\.md now/);
  assert.equal(co("c1").sql.exec("SELECT COUNT(*) AS n FROM document WHERE title = 'Business Profile'").toArray()[0].n, 0);
  assert.match(String(co("c1").sql.exec("SELECT content FROM document WHERE title = 'FIRM.md'").toArray()[0].content), /\(founder, 16 Dec\)/);
  // By its own name: no note
  const own = await tool(ada, "readFile", { company: "bakery", id: "FIRM.md" });
  assert.equal(own.data.renamed, undefined);
  // Not renamed yet (an object that didn't run since): its old title still reads it
  co("c3").write("Business Profile", "c3's profile");
  const c3 = (await mcpRunTool(mcpContext({ sql: co("c3").sql, db: DB, apps: co("c3").apps, companyId: "c3", companySlug: "c3", companyName: "C3" } as any, { userId: "u1", grantId: "g", client: "x" }), "readFile", { id: "Business Profile" })) as any;
  assert.match(c3.content[0].text, /c3's profile/);
});

await test("FIRM.md: a \"Business Profile\" restored from the trash becomes FIRM.md (none there); beside a FIRM.md both stay; writeFile to the old title writes FIRM.md", async () => {
  const run = async (f: ReturnType<typeof fakeCompany>, id: string, name: string, args: unknown) =>
    JSON.parse(((await mcpRunTool(mcpContext({ sql: f.sql, db: DB, apps: f.apps, companyId: id, companySlug: id, companyName: id } as any, { userId: "u1", grantId: "g", client: "x" }), name, args)) as any).content[0].text);
  // Deleted before the rename, restored after it: FIRM.md
  const a = fakeCompany({ companyId: "fmr1" });
  a.write("Business Profile", "old profile");
  const docId = String(a.sql.exec("SELECT id FROM document WHERE title = 'Business Profile'").toArray()[0].id);
  const del = await run(a, "fmr1", "deleteDocuments", { paths: ["Business Profile"] });
  assert.ok(del.trashed?.[0]?.id, JSON.stringify(del));
  assert.equal(firmMdRename(a.sql), "none");
  const back = await run(a, "fmr1", "restoreFromTrash", { id: del.trashed[0].id });
  assert.equal(back.error, undefined, JSON.stringify(back));
  assert.match(back.renamed, /is FIRM\.md now/);
  assert.deepEqual(docRows(a.sql), [{ id: docId, title: "FIRM.md", content: "old profile" }], "the same document, as FIRM.md");
  // Beside a FIRM.md: both stay; writeFile to the old title writes FIRM.md
  const b = fakeCompany({ companyId: "fmr2" });
  b.write("Business Profile", "older");
  const del2 = await run(b, "fmr2", "deleteDocuments", { paths: ["Business Profile"] });
  b.write("FIRM.md", "newer");
  const back2 = await run(b, "fmr2", "restoreFromTrash", { id: del2.trashed[0].id });
  assert.equal(back2.renamed, undefined);
  assert.deepEqual(docRows(b.sql).map((r: any) => [r.title, r.content]), [["Business Profile", "older"], ["FIRM.md", "newer"]]);
  const w2 = await run(b, "fmr2", "writeFile", { title: "Business Profile", content: "newest" });
  assert.equal(w2.title, "FIRM.md");
  assert.deepEqual(docRows(b.sql).map((r: any) => [r.title, r.content]), [["Business Profile", "older"], ["FIRM.md", "newest"]], "no second FIRM.md, the old one untouched");
  // Only a "Business Profile" (put back by an older path): writeFile renames it first, then writes it
  const c = fakeCompany({ companyId: "fmr3" });
  c.write("Business Profile", "before");
  const cId = String(c.sql.exec("SELECT id FROM document").toArray()[0].id);
  const w3 = await run(c, "fmr3", "writeFile", { title: "Business Profile", content: "after" });
  assert.equal(w3.error, undefined, JSON.stringify(w3));
  assert.equal(w3.id, cId, "the same document");
  assert.match(w3.renamed, /FIRM\.md now/);
  assert.deepEqual(docRows(c.sql), [{ id: cId, title: "FIRM.md", content: "after" }], "one document");
});

// ---------- Before migration 0134 ----------

await test("before migration 0134: no context read, a write says it isn't on, the log still works", async () => {
  const old = new DatabaseSync(":memory:");
  old.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, slug TEXT, created_at TEXT); CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT)`);
  old.exec(`INSERT INTO "company" VALUES ('o1', 'u1', 'Old', 'old', '2026-01-01')`);
  const oldDb = d1(old);
  assert.equal((await readContexts(oldDb, ["o1"])).size, 0);
  assert.match(String(((await saveContext(oldDb, "o1", { stage: "live" }, "founder")) as any).error), /isn't on yet/);
  assert.equal(await allContexts(oldDb), null);
  assert.match(adminContextHTML(null), /migration 0134 not applied/);
});

await test("context documents: by their names, most relevant first, newest first; not apps', repos', meetings' or CRM files", () => {
  const f = fakeCompany({ companyId: "d1" });
  for (const t of ["Business Profile", "business-profile.md", "notes/strategy.md", "KPIs", "apps/site/about.html", "repos/x/plan.md", "Invoice 12", "Milestones"]) f.write(t, "x");
  assert.deepEqual(contextDocs(f.sql), ["business-profile.md", "Business Profile", "Milestones", "KPIs", "notes/strategy.md"]);
  // FIRM.md is the company's profile (firm-md.ts), in any case; not a FIRM.md under apps/
  f.write("FIRM.md", "x");
  f.write("apps/site/FIRM.md", "x");
  assert.equal(contextDocs(f.sql)[0], "FIRM.md");
  assert.ok(!contextDocs(f.sql).includes("apps/site/FIRM.md"));
  const firm = fakeCompany({ companyId: "d-firm" });
  firm.write("firm.md", "x");
  assert.equal(profilePath(firm.sql), "firm.md");
  // The names the one-time pass found, in several languages, in any folder
  const g = fakeCompany({ companyId: "d2" });
  const names = [
    "Mission", "Market Research", "Business Concept", "Plano de Negócio", "Growth log", "ana/00-contexto.md", "Over ons", "Strategy",
    "À propos.md", "Sobre nós", "Über uns.md", "Vision & values", "Pitch deck.md", "Project brief", "brief.md", "ICP.md", "Doelgroep", "Pricing",
    "Our offering", "Marketing plan", "Research findings", "Competitors.md", "Company notes", "Contexte", "Plan de negocios", "Missão e visão",
    "Bedrijfsplan", "Target audience", "Tone of voice", "Company Profile v2.1", "Plan v1.2", "Purpose"
  ];
  for (const t of names) g.write(t, "x");
  for (const t of ["meetings/abc/transcript-strategy.md", "crm/customers.md", "leads/pricing.md", "apps/site/about.md", "docs/node_modules/x/README-about.md", "Mission.png", "pitch-deck.pdf", "Recipes", "Invoice 12", "Notes", "LinkedIn profile", "Concept nieuwsbrief", "Brief aan de gemeente", "Groceries",
    // People's data and one-deal files: never read into the pass
    "customers.csv", "klanten.csv", "clients.json", "Audience.csv", "data/crm/customers.md", "Customers", "Personas", "Customer interviews.md",
    "Strategy call transcript.md", "Offer letter John Doe.md", "Job offer", "config/services.yaml", "context.json", "docs/meetings/x/Mission.md",
    "CRM/Strategy.md", "Meetings/x/Strategy.md", "Founder profile", "Instagram profile bio", "Profile - Sarah Johnson.md", "team/profiel-jan.md",
    "Computer vision notes", "docs/vision-api.md", "Mission control", "About the refund policy", "Google Business Profile setup.md", "Meal plan",
    "Business Profile.pdf"]) g.write(t, "x");
  const all = contextDocs(g.sql, 100);
  assert.deepEqual([...all].sort(), [...names].sort(), "each found, the rest not");
  const tier = (t: string) => all.indexOf(t);
  // Profile, plan, concept and context first; then about and mission; then strategy, customers and pricing; then research and logs
  for (const [a, b] of [["Plano de Negócio", "Mission"], ["ana/00-contexto.md", "Over ons"], ["Mission", "Strategy"], ["Sobre nós", "Pricing"], ["Strategy", "Market Research"], ["Marketing plan", "Growth log"]]) {
    assert.ok(tier(a) < tier(b), `${a} before ${b}`);
  }
  // Newest first within a tier
  assert.ok(tier("Bedrijfsplan") < tier("Business Concept"), "newer first");
  // The caps: 10 names by default, the pass reads 5
  assert.equal(contextDocs(g.sql).length, 10);
  assert.deepEqual(contextDocs(g.sql, 5), all.slice(0, 5));
  assert.ok(all.slice(0, 5).every((t) => ["Business Concept", "Plano de Negócio", "ana/00-contexto.md", "Contexte", "Plan de negocios", "Bedrijfsplan", "Company Profile v2.1"].includes(t)), all.slice(0, 5).join(", "));
  // A document saved twice is listed once
  g.write("Mission", "y");
  assert.equal(contextDocs(g.sql, 100).filter((t) => t === "Mission").length, 1);
});

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * DAY).toISOString();
  run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`, crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
