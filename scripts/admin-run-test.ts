// Checks for running the company AI from the admin API (no Cloudflare, no
// AI provider): node scripts/check-admin-run.mjs
// - the read scope (admin_read): the exact tool list, and none of the tools
//   that write, send, deploy, delete or make cards; every tool is classified,
//   so a new tool must be put on one side; testApp only GET/HEAD there
// - admin auth on every new endpoint, and the admin-guard rules (Origin,
//   bearer, JSON) for its writes; the audit log keeps mode and message
// - an ephemeral (read) turn stores nothing and sends no chat update, but
//   the AI sees the recent chat; a write turn is stored, marked as from
//   OpenPolsia support, and later chats label it for the AI
// - credits: admin chat turns and support tasks never change tasks_used;
//   their AI cost is recorded as admin_chat / admin_task
// - eval companies: made for the eval users, deletable only when they are
//   eval companies, and left out of the customers' metrics and daily report
// - the eval scenario format: every scenario in scripts/evals parses, bad
//   ones are refused with reasons, the checks, and the .xlsx fixture
// Runs with Node's SQLite standing in for D1 and the Durable Object's SQL,
// and a mock language model (ai/test).
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { MockLanguageModelV3 } from "ai/test";
import { toolNamesFor, scopedTools, TOOL_SCOPES, executeOperatorTask, type OperatorContext } from "../src/llm-operator";
import { APP_WRITE_TOOLS } from "../src/apps";
import { REPO_WRITE_TOOLS } from "../src/repos";
import { TRASH_WRITE_TOOLS } from "../src/trash";
import { adminChatTurn, buildChatHistory, parseAdminChat, taskLog, cutResult } from "../src/admin-run";
import { handleAdmin } from "../src/admin";
import { adminWriteRefusal } from "../src/admin-guard";
import { windowStats } from "../src/monitor";
import { taskOutcomes } from "../src/pages/admin-metrics";
import { EVAL_USER_IDS, notEvalCompany } from "../src/evals";
import { SUPPORT_SCOPE, supportPrivilege, useUpSupportPrivilege, makeNormalTask } from "../src/support-tasks";
import { CARD_TABLE_SQL } from "../src/cards";
import { REPO_TABLE_SQL } from "../src/repos";
import { SECRET_TABLE_SQL } from "../src/secrets";
import { MAIL_QUOTA_TABLE_SQL } from "../src/mail";
import { ensureAnalytics } from "../src/analytics";
// @ts-ignore plain JS module
import { parseScenario, evaluateChecks, combineRuns, buildXlsx } from "./evals/scenario.mjs";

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
function mainDb(migrated = true) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, task_credits INTEGER DEFAULT 50, tasks_used INTEGER DEFAULT 0, subscription_status TEXT DEFAULT 'none', stripe_subscription_id TEXT, subscribed_company_count INTEGER DEFAULT 0);
    CREATE TABLE usage_event (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, company_id TEXT, kind TEXT NOT NULL, model TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, quantity INTEGER NOT NULL DEFAULT 1, estimated INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE revenue_event (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, user_id TEXT, stripe_customer_id TEXT, amount_usd REAL NOT NULL, kind TEXT NOT NULL, billing_reason TEXT);
    CREATE TABLE task_event (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT, title TEXT, setup INTEGER, status TEXT, model TEXT, created_at TEXT);
    CREATE TABLE ai_slot (id TEXT PRIMARY KEY, company_id TEXT, acquired_at TEXT, expires_at TEXT);
    CREATE TABLE admin_token (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, company_id TEXT);
  `);
  if (migrated) db.exec(readFileSync(join(ROOT, "migrations/0025_admin_runs.sql"), "utf8"));
  return db;
}

/** A company's Durable Object SQL with the tables the AI's prompt reads. */
function companySql() {
  const db = new DatabaseSync(":memory:");
  const sql = shim(db);
  db.exec(`
    CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', created_at TEXT NOT NULL,
      recurrence TEXT, next_run_at TEXT, setup INTEGER NOT NULL DEFAULT 0, routine TEXT, attempts INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0, source TEXT, scope TEXT);
    CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, source TEXT, run_id TEXT);
    CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, created_at TEXT NOT NULL, reply_to TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, origin TEXT);
  `);
  db.exec(CARD_TABLE_SQL);
  try {
    db.exec("ALTER TABLE card ADD COLUMN origin TEXT NOT NULL DEFAULT 'operator'");
  } catch {}
  db.exec(REPO_TABLE_SQL);
  try {
    db.exec("ALTER TABLE repo ADD COLUMN public INTEGER NOT NULL DEFAULT 0");
  } catch {}
  db.exec(SECRET_TABLE_SQL);
  db.exec(MAIL_QUOTA_TABLE_SQL);
  ensureAnalytics(sql as any);
  return { db, sql };
}

const usage = { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 50, text: 50, reasoning: 0 } };
const finish = (unified: "stop" | "tool-calls") => ({ unified, raw: unified });
/** A model that calls one tool, then answers with text. */
function scriptedModel(tool: string, input: unknown, text: string) {
  return new MockLanguageModelV3({
    modelId: "mock",
    doGenerate: [
      { content: [{ type: "tool-call", toolCallId: "call-1", toolName: tool, input: JSON.stringify(input) }], finishReason: finish("tool-calls"), usage, warnings: [] },
      { content: [{ type: "text", text }], finishReason: finish("stop"), usage, warnings: [] }
    ] as any
  });
}
const offeredTools = (m: MockLanguageModelV3) => ((m.doGenerateCalls[0]?.tools || []) as any[]).map((t) => t.name).sort();

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function main() {
  // ---------- The read scope ----------
  console.log("read scope (admin_read)");
  const READ = [
    "appLogs", "appScriptRuns", "appUsage", "checkDomain", "getAnalytics", "listApps", "listCards", "listMail", "listSecrets", "listTasks",
    "queryAppDb", "readFile", "readMail", "repoHistory", "testApp", "webFetch", "webSearch", "stripeStatus", "stripeEvents", "listTrash"
  ];
  // Everything else: writes, sends, deploys, deletes, cards, company changes,
  // bash
  const NOT_READ = [
    "writeFile", "justBash", "createTask", "editTask", "sendMail", "sendMessage", "proposeCard", "draftReply", "markNoReply", "assignDomain",
    "decideCard", "updateCompany", "generateImage", "requestSecret", "setupPayments", "stripeTestEvent", "stripeBranding", ...APP_WRITE_TOOLS, ...REPO_WRITE_TOOLS, ...TRASH_WRITE_TOOLS
  ];
  const readTools = toolNamesFor("admin_read");
  const allTools = toolNamesFor();
  ok(eq(readTools, [...READ].sort()), "admin_read is exactly the read tools", readTools);
  ok(readTools.every((t) => !NOT_READ.includes(t)), "no write, send, deploy, delete or card tool in admin_read");
  for (const t of ["deployApp", "promoteApp", "rollbackApp", "deleteApp", "deleteRepo", "deleteDocuments", "restoreFromTrash", "sendMail", "writeFile", "justBash", "proposeCard", "createTask", "updateCompany", "commitFolder"]) {
    ok(!readTools.includes(t), `admin_read has no ${t}`);
  }
  const unclassified = allTools.filter((t) => !READ.includes(t) && !NOT_READ.includes(t));
  ok(!unclassified.length, "every tool is classified as read or not (a new tool must be added to one list)", unclassified);
  ok(eq([...TOOL_SCOPES.admin_read].sort(), readTools), "TOOL_SCOPES.admin_read names only tools that exist");

  // testApp in read mode: GET and HEAD only
  const tested: string[] = [];
  const fakeApps = { test: async (input: any) => (tested.push(input.method), { status: 200 }) } as any;
  const scoped = scopedTools({ sql: { exec: () => [] }, db: {} as D1Database, companyId: "c", companySlug: "s", companyName: "n", resendApiKey: "", anthropicApiKey: "", apps: fakeApps, toolScope: "admin_read" } as OperatorContext);
  const post = await scoped.testApp.execute({ name: "site", path: "/signup", method: "POST", body: "x" }, {});
  const get = await scoped.testApp.execute({ name: "site", path: "/", method: "GET" }, {});
  ok(post?.error && !tested.includes("POST"), "read mode: testApp refuses POST without sending it", post);
  ok(get?.status === 200 && tested.includes("GET"), "read mode: testApp GET goes to the preview");
  const allScoped = scopedTools({ sql: { exec: () => [] }, db: {} as D1Database, companyId: "c", companySlug: "s", companyName: "n", resendApiKey: "", anthropicApiKey: "", apps: fakeApps } as OperatorContext);
  await allScoped.testApp.execute({ name: "site", path: "/signup", method: "POST", body: "x" }, {});
  ok(tested.includes("POST"), "write mode: testApp may POST");

  // ---------- parseAdminChat ----------
  console.log("request rules");
  ok(eq(parseAdminChat({ message: "hi" }), { message: "hi", mode: "read", persist: false }), "default: read, not stored");
  ok(eq(parseAdminChat({ message: "hi", mode: "write" }), { message: "hi", mode: "write", persist: true }), "write: stored by default");
  ok(eq(parseAdminChat({ message: "hi", mode: "write", persist: false }), { message: "hi", mode: "write", persist: false }), "write with persist false");
  ok("error" in parseAdminChat({ message: "hi", mode: "admin" }), "unknown mode refused");
  ok("error" in parseAdminChat({ message: "" }), "empty message refused");
  ok("error" in parseAdminChat({ message: "hi", persist: "yes" }), "persist must be a boolean");

  // ---------- Admin chat turns: storage, labels, credits ----------
  console.log("admin chat turns");
  const main = mainDb();
  const DB = d1(main);
  main.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u1', 'Founder', 'founder@example.com', '2026-11-01', '2026-11-01')`).run();
  main.prepare(`INSERT INTO user_billing (user_id, task_credits, tasks_used, subscription_status) VALUES ('u1', 50, 3, 'none')`).run();
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES ('co1', 'u1', 'Acme Kites', 'acme', '2026-11-01')`).run();
  const co = companySql();
  co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES ('m1', 'user', 'Make the hero bigger please', '2026-11-29T10:00:00.000Z')");
  co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES ('m2', 'assistant', 'Done, the hero is bigger now.', '2026-11-29T10:00:01.000Z')");
  co.sql.exec("INSERT INTO task (id, title, status, created_at) VALUES ('t1', 'Write the mission', 'completed', '2026-11-28')");
  const chatCount = () => (co.db.prepare("SELECT COUNT(*) AS n FROM chat_message").get() as any).n;
  const tasksUsed = () => (main.prepare("SELECT tasks_used FROM user_billing WHERE user_id = 'u1'").get() as any).tasks_used;
  const base = { resendApiKey: "", anthropicApiKey: "" };
  const request = { companyId: "co1", companySlug: "acme", companyName: "Acme Kites", ownerUserId: "u1", ownerEmail: "founder@example.com" };

  const notified: string[] = [];
  const readModel = scriptedModel("listTasks", {}, "One task, completed: Write the mission.");
  const before = chatCount();
  const r1 = await adminChatTurn({ sql: co.sql, db: DB, base, request: { ...request, message: "What has the AI done so far?" }, evalCompany: false, notify: (t) => notified.push(t), model: readModel });
  ok(r1.status === 200 && /Write the mission/.test(String(r1.body.text)), "read turn answers", r1.body);
  const calls1 = r1.body.toolCalls as any[];
  ok(calls1?.[0]?.tool === "listTasks" && Array.isArray(calls1[0].result?.tasks), "the tool call comes back with its input and result", calls1);
  ok(r1.body.mode === "read" && r1.body.persist === false, "mode read, not stored");
  ok(chatCount() === before, "read turn: nothing stored in the chat");
  ok(!notified.includes("chat"), "read turn: no chat update to the dashboard", notified);
  ok(offeredTools(readModel).every((t) => READ.includes(t)) && offeredTools(readModel).includes("readFile"), "read turn: the model was offered only read tools", offeredTools(readModel));
  const prompt1 = JSON.stringify(readModel.doGenerateCalls[0]?.prompt);
  ok(prompt1.includes("Make the hero bigger please") && prompt1.includes("Done, the hero is bigger now."), "the AI sees the recent chat as context");
  ok(prompt1.includes("OpenPolsia support wrote this, not the founder") && prompt1.includes("What has the AI done so far?"), "the admin message is labelled as from support");
  ok(prompt1.includes("only tools that read"), "the system prompt says read mode");

  const writeModel = scriptedModel("writeFile", { title: "notes/support.md", content: "Checked by support" }, "I added notes/support.md.");
  const r2 = await adminChatTurn({ sql: co.sql, db: DB, base, request: { ...request, message: "Please add a short note document.", mode: "write" }, evalCompany: false, notify: (t) => notified.push(t), model: writeModel });
  ok(r2.status === 200 && r2.body.persist === true, "write turn: stored by default", r2.body);
  ok(offeredTools(writeModel).includes("writeFile") && offeredTools(writeModel).includes("deployApp") === false, "write turn: all tools (no apps in this check, so no app tools)", offeredTools(writeModel));
  const stored = co.db.prepare("SELECT role, type, source, content FROM chat_message WHERE source = 'support' ORDER BY created_at").all() as any[];
  ok(stored.length === 4, "write turn: message, tool call, tool result and reply stored", stored);
  ok(stored.every((m) => m.source === "support"), "write turn: every stored row is marked as from OpenPolsia support");
  ok(stored[0].role === "user" && stored[0].content === "Please add a short note document." && stored[3].content === "I added notes/support.md.", "write turn: in order, message first and reply last", stored);
  ok((co.db.prepare("SELECT COUNT(*) AS n FROM document WHERE title = 'notes/support.md'").get() as any).n === 1, "write turn: the tool ran");
  ok(notified.includes("chat"), "write turn: the founder's chat is updated");
  const later = buildChatHistory(co.sql);
  ok(later.some((m) => m.role === "user" && m.content.startsWith("(OpenPolsia support wrote this, not the founder.)")), "the founder's later chats label the support message for the AI");
  ok(buildChatHistory(co.sql, undefined, true).every((m) => !m.content.includes("OpenPolsia support wrote this")), "eval companies: no support label (the scenario plays the founder)");

  const r3model = scriptedModel("listTasks", {}, "ok");
  const r3 = await adminChatTurn({ sql: co.sql, db: DB, base, request: { ...request, message: "Try again", mode: "write", persist: false }, evalCompany: false, notify: (t) => notified.push(t), model: r3model });
  ok(r3.status === 400 && r3model.doGenerateCalls.length === 0, "write with persist false: refused (no AI call) outside eval companies", r3.body);
  const evalCo = companySql();
  const r3e = await adminChatTurn({ sql: evalCo.sql, db: DB, base, request: { ...request, message: "Try again", mode: "write", persist: false }, evalCompany: true, notify: () => {}, model: scriptedModel("listTasks", {}, "ok") });
  ok(r3e.status === 200 && r3e.body.persist === false && (evalCo.db.prepare("SELECT COUNT(*) AS n FROM chat_message").get() as any).n === 0, "eval company: write with persist false runs and isn't stored");

  ok(tasksUsed() === 3, "credits: tasks_used unchanged after admin chat turns (free plan with credits)", tasksUsed());
  const kinds = main.prepare("SELECT kind, COUNT(*) AS n FROM usage_event GROUP BY kind").all() as any[];
  ok(eq(kinds, [{ kind: "admin_chat", n: 3 }]), "AI cost recorded as admin_chat only", kinds);
  ok((main.prepare("SELECT MIN(cost_usd) AS c FROM usage_event").get() as any).c > 0, "admin_chat rows carry the cost");

  // The provider fails after a step: the finished step's tokens are recorded
  let failingCalls = 0;
  const failing = new MockLanguageModelV3({
    modelId: "mock",
    doGenerate: async () => {
      if (++failingCalls > 1) throw new Error("provider down");
      return { content: [{ type: "tool-call", toolCallId: "c1", toolName: "listTasks", input: "{}" }], finishReason: finish("tool-calls"), usage, warnings: [] } as any;
    }
  });
  const rf = await adminChatTurn({ sql: co.sql, db: DB, base, request: { ...request, message: "Check the tasks" }, evalCompany: false, notify: () => {}, model: failing });
  ok(
    (rf.body.errors as string[]).some((e) => e.includes("provider down")) && (rf.body.toolCalls as any[])[0]?.tool === "listTasks" && (rf.body.costUsd as number) > 0,
    "provider fails mid-run: errors, the finished tool call, and its cost are in the answer",
    rf.body
  );
  ok((main.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE kind = 'admin_chat'").get() as any).n === 4, "provider fails mid-run: the partial cost is recorded");

  // Web searches during an admin run are admin cost, not the customer's
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ results: [] })) as any;
  try {
    const ws = scopedTools({ sql: co.sql, db: DB, companyId: "co1", companySlug: "acme", companyName: "n", resendApiKey: "", anthropicApiKey: "", parallelApiKey: "k", toolScope: "admin_read", supportRun: { mode: "read" } } as OperatorContext);
    await ws.webSearch.execute({ objective: "x", max_results: 1 }, {});
    await ws.webFetch.execute({ url: "https://example.com" }, {});
    const founderWs = scopedTools({ sql: co.sql, db: DB, companyId: "co1", companySlug: "acme", companyName: "n", resendApiKey: "", anthropicApiKey: "", parallelApiKey: "k" } as OperatorContext);
    await founderWs.webSearch.execute({ objective: "x", max_results: 1 }, {});
  } finally {
    globalThis.fetch = realFetch;
  }
  const par = main.prepare("SELECT kind, COUNT(*) AS n FROM usage_event WHERE kind LIKE '%parallel%' GROUP BY kind ORDER BY kind").all() as any[];
  ok(eq(par, [{ kind: "admin_parallel_extract", n: 1 }, { kind: "admin_parallel_search", n: 1 }, { kind: "parallel_search", n: 1 }]), "webSearch/webFetch in an admin run: admin_parallel_*; the founder's own: parallel_*", par);
  main.exec("DELETE FROM usage_event WHERE kind LIKE '%parallel%'");
  const bad = await adminChatTurn({ sql: co.sql, db: DB, base, request: { ...request, message: "x", mode: "delete" }, evalCompany: false, notify: () => {}, model: readModel });
  ok(bad.status === 400, "a bad mode is refused before any AI call");

  // A support task: never charged, recorded as admin_task
  let charged = 0;
  const taskModel = scriptedModel("listTasks", {}, "Checked.");
  const supportRunUsage: any = await executeOperatorTask(
    {
      sql: co.sql, db: DB, companyId: "co1", companySlug: "acme", companyName: "Acme Kites", resendApiKey: "", anthropicApiKey: "",
      subscriptionActive: true, paidSubscriber: false, taskCreditsRemaining: 47, toolScope: "admin_read", supportRun: { mode: "read" },
      onTaskCreditUsed: async () => void charged++
    },
    "t2", "Look at the tasks", "", { model: taskModel }
  );
  ok(charged === 0, "support task: no credit charged even when a charge callback is there");
  ok(supportRunUsage?.usage?.costUsd > 0 && supportRunUsage.usage.model === "claude-haiku-5-5", "support task: the run returns its model and cost (for the task log)", supportRunUsage);
  ok((main.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE kind = 'admin_task'").get() as any).n === 1, "support task: AI cost recorded as admin_task");
  ok(offeredTools(taskModel).every((t) => READ.includes(t)), "read-mode support task: only read tools offered");
  const log = taskLog(co.db.prepare("SELECT type, content FROM chat_message WHERE task_id = 't2' ORDER BY created_at").all() as any[]);
  ok(log.toolCalls[0]?.tool === "listTasks" && "result" in log.toolCalls[0] && log.text === "Checked.", "task log: calls paired with results, and the final text", log);
  // A task run that fails after a step: the finished step's cost is recorded
  let taskFailCalls = 0;
  const taskFailing = new MockLanguageModelV3({
    modelId: "mock",
    doGenerate: async () => {
      if (++taskFailCalls > 1) throw new Error("provider down");
      return { content: [{ type: "tool-call", toolCallId: "c1", toolName: "listTasks", input: "{}" }], finishReason: finish("tool-calls"), usage, warnings: [] } as any;
    }
  });
  let taskErr: any = null;
  await executeOperatorTask(
    { sql: co.sql, db: DB, companyId: "co1", companySlug: "acme", companyName: "Acme Kites", resendApiKey: "", anthropicApiKey: "", subscriptionActive: true, toolScope: "admin_read", supportRun: { mode: "read" } },
    "t3", "Look again", "", { model: taskFailing }
  ).catch((e) => (taskErr = e));
  ok(taskErr?.stepsDone === 1 && taskErr?.usage?.costUsd > 0, "failed task run: the error carries the finished steps' cost", taskErr && { stepsDone: taskErr.stepsDone, usage: taskErr.usage });
  ok((main.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE kind = 'admin_task'").get() as any).n === 2, "failed task run: the partial cost is recorded");

  // ---------- Support tasks: one privileged run ----------
  console.log("support tasks");
  ok(eq(supportPrivilege({ source: "support", scope: SUPPORT_SCOPE.read }), { mode: "read", followUps: false }), "support_read: read tools, no follow-ups");
  ok(eq(supportPrivilege({ source: "support", scope: SUPPORT_SCOPE.write }), { mode: "write", followUps: true }), "support_write: all tools, follow-ups are support tasks");
  ok(eq(supportPrivilege({ source: "support", scope: SUPPORT_SCOPE.followUp }), { mode: "write", followUps: false }), "a follow-up: all tools, but its own tasks are normal");
  ok(supportPrivilege({ source: "support", scope: SUPPORT_SCOPE.done }) === null, "after its run: no privilege (a normal task when it runs again)");
  ok(supportPrivilege({ source: "support", scope: SUPPORT_SCOPE.write, recurrence: "hourly" }) === null, "a support task with a recurrence has no privilege");
  ok(supportPrivilege({ source: null, scope: SUPPORT_SCOPE.write }) === null && supportPrivilege({ source: "support", scope: "admin_read" }) === null, "no privilege without source support and a support scope");
  const st = companySql();
  const stTask = (id: string, scope: string) =>
    st.sql.exec("INSERT INTO task (id, title, status, source, scope, created_at) VALUES (?, 'Fix the form', 'failed', 'support', ?, '2026-11-30')", id, scope);
  const row = (id: string) => st.db.prepare("SELECT source, scope, recurrence, status FROM task WHERE id = ?").get(id) as any;
  stTask("s1", SUPPORT_SCOPE.write);
  useUpSupportPrivilege(st.sql, "s1");
  ok(row("s1").source === "support" && row("s1").scope === SUPPORT_SCOPE.done && supportPrivilege(row("s1")) === null, "the run uses the privilege up; the label stays");
  makeNormalTask(st.sql, "s1");
  ok(row("s1").source === null && row("s1").scope === null, "Retry (makeNormalTask): a normal task, charged and gated");
  const founderTools = scopedTools({ sql: st.sql, db: DB, companyId: "co1", companySlug: "acme", companyName: "n", resendApiKey: "", anthropicApiKey: "" } as OperatorContext);
  stTask("s2", SUPPORT_SCOPE.write);
  await founderTools.editTask.execute({ id: "s2", status: "completed" }, {});
  ok(row("s2").source === "support" && row("s2").scope === SUPPORT_SCOPE.write, "editTask marking it completed: still a support task");
  await founderTools.editTask.execute({ id: "s2", status: "todo" }, {});
  ok(row("s2").source === null && row("s2").scope === null && row("s2").status === "todo", "editTask back to todo: a normal task (no free re-run)", row("s2"));
  stTask("s3", SUPPORT_SCOPE.write);
  await founderTools.editTask.execute({ id: "s3", recurrence: "hourly" }, {});
  ok(row("s3").source === null && supportPrivilege(row("s3")) === null, "editTask with a recurrence: a normal routine (no free repeating runs)", row("s3"));
  stTask("s4", SUPPORT_SCOPE.read);
  await founderTools.editTask.execute({ id: "s4", description: "do something else" }, {});
  ok(row("s4").source === null, "editTask changing the text: a normal task");
  const created = async (ctxExtra: Partial<OperatorContext>, input: Record<string, unknown>) => {
    const t = scopedTools({ sql: st.sql, db: DB, companyId: "co1", companySlug: "acme", companyName: "n", resendApiKey: "", anthropicApiKey: "", ...ctxExtra } as OperatorContext);
    const out = await t.createTask.execute({ description: "", ...input }, {});
    return row(out.id);
  };
  const f1 = await created({ supportRun: { mode: "write", followUps: true } }, { title: "Follow up" });
  ok(f1.source === "support" && f1.scope === SUPPORT_SCOPE.followUp, "createTask in a write support run: a support follow-up (one run, never charged)", f1);
  const f2 = await created({ supportRun: { mode: "write", followUps: false } }, { title: "Follow up of a follow-up" });
  ok(f2.source === null && f2.scope === null, "createTask in a follow-up's run: a normal task (no chain of free runs)");
  const f3 = await created({ supportRun: { mode: "write", followUps: true } }, { title: "Every hour", recurrence: "hourly" });
  ok(f3.source === null && f3.recurrence === "hourly", "createTask with a recurrence in a support run: a normal routine");
  const f4 = await created({}, { title: "Founder's own" });
  ok(f4.source === null && f4.scope === null, "createTask in the founder's chat: a normal task");

  const cut = cutResult({ big: "x".repeat(10_000) }) as any;
  ok(cut.truncated === true && cut.start.length === 4000 && eq(cutResult({ a: 1 }), { a: 1 }), "long tool results are cut (short ones kept)");

  // ---------- Admin API: auth, guard, audit, eval companies ----------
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
          if (u.pathname === "/admin/chat") return Response.json({ text: "hello", toolCalls: [{ tool: "readFile", input: {}, result: { content: "y".repeat(9000) } }], mode: body.mode, persist: body.persist, errors: [] });
          if (u.pathname === "/tasks") return Response.json({ id: "task-9", mode: body.mode });
          if (u.pathname.startsWith("/admin/task/")) return Response.json({ task: { id: "task-9", status: "completed", created_at: "2026-11-30T00:00:00Z", scope: "support_read", title: "T", run_usage: JSON.stringify({ model: "claude-haiku-5-5", costUsd: 0.0123, inputTokens: 900, outputTokens: 40 }) }, messages: [{ type: "message", content: "Done" }] });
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
    ["POST", "/admin/api/company/co1/chat"],
    ["POST", "/admin/api/company/co1/task"],
    ["GET", "/admin/api/company/co1/task/task-9"],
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
  ok(adminWriteRefusal(new Request("https://openpolsia.com/admin/api/company/co1/chat", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }), new URL("https://openpolsia.com/admin/api/company/co1/chat"), env) === null, "a bearer JSON write without Origin goes through the guard");
  ok(doCalls.length === 0, "nothing reached a company before auth", doCalls);

  const chatRes = await call("POST", "/admin/api/company/acme/chat", { body: { message: "Why is the form broken?" } });
  ok(chatRes.status === 200 && chatRes.data.text === "hello", "chat: answered with a valid token (company by slug)", chatRes);
  const sent = doCalls.find((c) => c.path === "/admin/chat")?.body;
  ok(sent?.mode === "read" && sent?.persist === false && sent?.ownerUserId === "u1" && sent?.companyId === "co1", "chat: read, not stored, with the owner (for the plan)", sent);
  ok(chatRes.data.toolCalls[0].result.truncated === true, "chat: long tool results are cut in the answer");
  const full = await call("POST", "/admin/api/company/acme/chat?full=1", { body: { message: "again", mode: "write" } });
  ok(full.data.toolCalls[0].result.content?.length === 9000, "chat ?full=1: results as they are");
  const audit = main.prepare("SELECT method, path, company_id, detail FROM admin_audit WHERE path LIKE '%/chat%' ORDER BY id").all() as any[];
  ok(audit.length === 2 && JSON.parse(audit[0].detail).message === "Why is the form broken?" && JSON.parse(audit[1].detail).mode === "write" && JSON.parse(audit[1].detail).persist === true, "audit: every chat call with its mode, persist and message", audit);
  ok((await call("POST", "/admin/api/company/acme/chat", { body: { message: "x", mode: "root" } })).status === 400, "chat: unknown mode refused");

  const taskRes = await call("POST", "/admin/api/company/co1/task", { body: { title: "Check the site", wait: true } });
  ok(doCalls.find((c) => c.path === "/tasks")?.body?.mode === "read", "task: read mode by default");
  ok(taskRes.data.status === "completed" && taskRes.data.done === true && taskRes.data.text === "Done" && taskRes.data.mode === "read", "task wait: status and log", taskRes.data);
  ok(taskRes.data.costUsd === 0.0123 && taskRes.data.model === "claude-haiku-5-5" && taskRes.data.usage.inputTokens === 900, "task log: the cost of this task's own run (task.run_usage)", taskRes.data);
  const logs = await call("GET", "/admin/api/company/acme/apps/site/logs?env=preview&limit=500");
  ok(logs.status === 200 && logs.data.app === "site" && logs.data.env === "preview" && logs.data.limit === "200", "app logs: the app's lines (env and limit passed on, limit capped)", logs.data);
  const tAudit = main.prepare("SELECT detail FROM admin_audit WHERE path LIKE '%/task' ORDER BY id DESC LIMIT 1").get() as any;
  ok(JSON.parse(tAudit.detail).title === "Check the site" && JSON.parse(tAudit.detail).wait === true, "audit: the task's title, mode and wait");

  // Eval companies
  const made = await call("POST", "/admin/api/eval/company", { body: { name: "Kettle & Kiln", description: "Made-up pottery studio", tier: "paid", documents: [{ title: "a.md", content: "x" }] } });
  ok(made.status === 200 && /^ev_[0-9a-f]{10}$/.test(made.data.slug), "eval company made", made);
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

  // ---------- Deployed before migration 0025 ----------
  console.log("before migration 0025");
  const pre = mainDb(false);
  const preDB = d1(pre);
  pre.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('tk1', ?, 'admin1', '2026-11-01', '2999-01-01')`).run(await sha256hex(TOKEN));
  pre.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt) VALUES ('u1', 'Founder', 'founder@example.com', '2026-11-01', '2026-11-01')`).run();
  pre.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES ('co1', 'u1', 'Acme Kites', 'acme', '2026-11-01')`).run();
  pre.prepare(`INSERT INTO usage_event (id, created_at, company_id, kind, cost_usd) VALUES ('p1', ?, 'co1', 'chat', 1.5)`).run(new Date().toISOString());
  const preEnv = { ...env, DB: preDB };
  const preCall = async (method: string, path: string, body?: unknown) => {
    const url = new URL("https://openpolsia.com" + path);
    const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
    if (method !== "GET") headers["content-type"] = "application/json";
    const res = (await handleAdmin(new Request(url, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }), preEnv, auth, url))!;
    return { status: res.status, data: (await res.json().catch(() => null)) as any };
  };
  const preChat = await preCall("POST", "/admin/api/company/acme/chat", { message: "Hello" });
  ok(preChat.status === 200, "admin calls work without admin_audit.detail", preChat);
  ok((pre.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE path LIKE '%/chat'").get() as any).n === 1, "... and are still in the audit log (without the detail)");
  ok((await preCall("GET", "/admin/api/companies")).status === 200, "the company list works without eval_company");
  ok((await preCall("POST", "/admin/api/eval/company", { name: "x", tier: "free" })).status === 503, "eval companies answer 503 until the migration");
  const preWin = (await windowStats({ DB: preDB } as any, new Date(Date.now() - 3600_000).toISOString())) as any;
  ok(preWin.ai_cost === 1.5, "daily report numbers work without eval_company (nothing left out)", preWin);
  ok(Array.isArray((await taskOutcomes(preDB)).tasks), "task outcomes work without eval_company");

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
  main.prepare(`INSERT INTO task_event (company_id, title, setup, status, model, created_at) VALUES ('co1', 'A', 0, 'completed', 'm', ?), (?, 'B', 0, 'failed', 'm', ?)`).run(now, free.data.id, now);
  const w = (await windowStats({ DB } as any, new Date(Date.now() - 3600_000).toISOString())) as any;
  ok(w.ai_cost === 3 && w.parallel_cost === 0.25, "daily report: customers' AI and Parallel cost leave out eval companies and admin runs", w);
  ok(w.admin_cost === 28.5, "daily report: admin & eval cost on its own line (admin runs + everything eval companies cost)", w);
  ok(w.tasks === 1 && w.chats === 1 && w.tasks_failed === 0, "daily report: tasks and chats are customers' only", w);
  ok(w.signups === 2, "daily report: sign-ups leave out the eval users", w);
  const outcomes = await taskOutcomes(DB);
  ok(outcomes.tasks.length === 1 && outcomes.tasks[0].runs === 1 && outcomes.tasks[0].failed === 0, "task outcomes leave out eval companies", outcomes);
  ok(!(main.prepare(`SELECT id FROM usage_event WHERE ${notEvalCompany("company_id")}`).all() as any[]).some((r) => r.id === "x4"), "notEvalCompany: a deleted eval company stays left out");
  ok((main.prepare(`SELECT COUNT(*) AS n FROM usage_event WHERE ${notEvalCompany("company_id")}`).get() as any).n === 4, "notEvalCompany: only the customer's rows", main.prepare("SELECT id FROM usage_event").all());

  // ---------- Eval scenarios ----------
  console.log("eval scenarios");
  const dir = join(ROOT, "scripts/evals");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  ok(files.length >= 6, `${files.length} scenarios`);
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
