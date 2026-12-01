// Checks for what a chat turn and a task run store (no Cloudflare, no AI
// provider): node scripts/check-chat.mjs
// - a streamed chat turn (runOperator) stores, in the order they came:
//   each text part (before, between and after tool calls) as its own
//   message, one row per tool call and one per result, both with the call
//   id; nothing is left "streaming" afterwards
// - the reply is never lost: not when the last text lands on a save
//   boundary, not when the last step has no text, not when the provider
//   fails after a tool call (the founder gets the error text instead)
// - a tool that fails gets a result row with its error
// - the stream sends the call id with each tool call and result, so the
//   dashboard folds a result into its call
// - the reply as emailed is every text part of the turn, and the next
//   turn's history has it as one message
// - a task run (executeOperatorTask) stores its text parts and tool rows
//   in the same order
// Runs with Node's SQLite standing in for D1 and the Durable Object's SQL,
// and a mock language model (ai/test).
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV3 } from "ai/test";
import { runOperator, executeOperatorTask, type OperatorContext } from "../src/llm-operator";
import { buildChatHistory } from "../src/admin-run";
import { CARD_TABLE_SQL } from "../src/cards";
import { REPO_TABLE_SQL } from "../src/repos";
import { SECRET_TABLE_SQL } from "../src/secrets";
import { MAIL_QUOTA_TABLE_SQL } from "../src/mail";
import { ensureAnalytics } from "../src/analytics";

let failures = 0;
function ok(cond: unknown, msg: string, detail?: unknown) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log("       " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 1500));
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

/** D1 on Node's SQLite (prepare/bind/first/all/run). */
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (db.prepare(q).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(q).all(...args) }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}

function mainDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE usage_event (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, company_id TEXT, kind TEXT NOT NULL, model TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, quantity INTEGER NOT NULL DEFAULT 1, estimated INTEGER NOT NULL DEFAULT 0);`);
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
    CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, source TEXT);
    CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, created_at TEXT NOT NULL, reply_to TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, origin TEXT);
  `);
  db.exec(CARD_TABLE_SQL);
  try {
    db.exec("ALTER TABLE card ADD COLUMN origin TEXT NOT NULL DEFAULT 'operator'");
  } catch {}
  db.exec(REPO_TABLE_SQL);
  db.exec(SECRET_TABLE_SQL);
  db.exec(MAIL_QUOTA_TABLE_SQL);
  ensureAnalytics(sql as any);
  return { db, sql };
}

const usage = { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 50, text: 50, reasoning: 0 } };
const finish = (unified: "stop" | "tool-calls" | "error") => ({ unified, raw: unified });

type Part =
  | { text: string }
  | { call: string; tool: string; input?: unknown }
  | { error: string };
/** One streamed step: text deltas (each string one delta), tool calls, or a
 *  provider error, then its finish. */
function streamStep(parts: Part[]) {
  const chunks: any[] = [{ type: "stream-start", warnings: [] }];
  let n = 0;
  let calls = false;
  let failed = false;
  for (const p of parts) {
    if ("text" in p) {
      const id = "t" + n++;
      chunks.push({ type: "text-start", id }, { type: "text-delta", id, delta: p.text }, { type: "text-end", id });
    } else if ("call" in p) {
      calls = true;
      chunks.push({ type: "tool-call", toolCallId: p.call, toolName: p.tool, input: JSON.stringify(p.input ?? {}) });
    } else {
      failed = true;
      chunks.push({ type: "error", error: new Error(p.error) });
    }
  }
  if (!failed) chunks.push({ type: "finish", finishReason: finish(calls ? "tool-calls" : "stop"), usage });
  return {
    stream: new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      }
    })
  };
}
function streamModel(steps: Part[][]) {
  let i = 0;
  return new MockLanguageModelV3({ modelId: "mock", doStream: async () => streamStep(steps[Math.min(i++, steps.length - 1)]) as any });
}

/** A chat turn as the company DO starts it (chatTurn): the founder's
 *  message, the streaming placeholder, then runOperator. Returns the NDJSON
 *  events, the stored chat and the reply. */
async function chatTurn(steps: Part[][]) {
  const co = companySql();
  const db = d1(mainDb());
  const userAt = new Date(Date.now() - 1000).toISOString();
  co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES ('u1', 'user', 'How are my tasks?', ?)", userAt);
  co.sql.exec("INSERT INTO chat_message (id, role, type, content, created_at) VALUES ('s1', 'assistant', 'streaming', '', ?)", new Date().toISOString());
  let chatUpdates = 0;
  const ctx = {
    sql: co.sql, db, companyId: "co1", companySlug: "acme", companyName: "Acme Kites", resendApiKey: "", anthropicApiKey: "",
    subscriptionActive: true, paidSubscriber: true, taskCreditsRemaining: 50, toolScope: "admin_read",
    onDataChange: (t: string) => void (t === "chat" && chatUpdates++)
  } as unknown as OperatorContext;
  const out = runOperator(ctx, [{ role: "user", content: "How are my tasks?" }], "s1", { model: streamModel(steps) });
  const body = await out.response.text();
  const reply = await out.reply;
  const events = body.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const rows = co.db.prepare("SELECT id, role, type, content FROM chat_message WHERE task_id IS NULL ORDER BY created_at ASC, rowid ASC").all() as any[];
  const shown = rows
    .filter((r) => r.type !== "streaming")
    .map((r) => (r.type === "message" ? `${r.role}: ${r.content}` : `${r.type} ${JSON.parse(r.content).tool} ${JSON.parse(r.content).callId ?? "-"}`));
  return { events, rows, shown, reply, chatUpdates, co };
}

async function main() {
  console.log("a streamed chat turn");
  {
    const t = await chatTurn([
      [{ text: "I'll look at your tasks." }, { call: "c1", tool: "listTasks" }],
      [{ text: "You have no open tasks." }]
    ]);
    ok(
      eq(t.shown, ["user: How are my tasks?", "assistant: I'll look at your tasks.", "tool_call listTasks c1", "tool_result listTasks c1", "assistant: You have no open tasks."]),
      "text before a tool call, the call, its result and the text after: each stored, in that order",
      t.shown
    );
    ok(!t.rows.some((r) => r.type === "streaming"), "nothing left streaming", t.rows);
    ok(t.reply === "I'll look at your tasks.\n\nYou have no open tasks.", "the reply (as emailed) is every text part", t.reply);
    const c = t.events.find((e) => e.t === "c");
    const r = t.events.find((e) => e.t === "r");
    ok(c && c.id === "c1" && c.tool === "listTasks" && r && r.id === "c1" && Array.isArray(r.result?.tasks ?? r.result), "the stream sends the call id with the call and with its result", t.events);
    ok(t.chatUpdates >= 1, "the dashboard is told the chat changed");
    ok(
      eq(buildChatHistory(t.co.sql), [{ role: "user", content: "How are my tasks?" }, { role: "assistant", content: "I'll look at your tasks.\n\nYou have no open tasks." }]),
      "the next turn's history has the reply as one message",
      buildChatHistory(t.co.sql)
    );
  }
  {
    const t = await chatTurn([
      [{ text: "Let me check." }, { call: "c1", tool: "listTasks" }],
      [{ text: "Still looking." }, { call: "c2", tool: "listTasks" }],
      [{ text: "All clear." }]
    ]);
    ok(
      eq(t.shown, [
        "user: How are my tasks?", "assistant: Let me check.", "tool_call listTasks c1", "tool_result listTasks c1",
        "assistant: Still looking.", "tool_call listTasks c2", "tool_result listTasks c2", "assistant: All clear."
      ]),
      "text between two tool calls stays between them",
      t.shown
    );
  }
  {
    // The last text lands exactly on the 200-character save, and the last
    // step has no text: the reply used to be stored empty
    const long = "x".repeat(200);
    const t = await chatTurn([[{ text: long }, { call: "c1", tool: "listTasks" }], []]);
    ok(t.shown.includes("assistant: " + long), "a reply that ends on a save boundary, before a last step without text, is kept", t.shown);
    ok(!t.rows.some((r) => r.type === "streaming"), "nothing left streaming");
    ok(!t.rows.some((r) => r.type === "message" && r.role === "assistant" && !r.content), "no empty reply stored", t.rows);
  }
  {
    const t = await chatTurn([[{ text: "A".repeat(150) }, { call: "c1", tool: "listTasks" }], [{ text: "B".repeat(50) }]]);
    ok(
      eq(t.shown.slice(1), ["assistant: " + "A".repeat(150), "tool_call listTasks c1", "tool_result listTasks c1", "assistant: " + "B".repeat(50)]),
      "both texts kept when the last one ends on a save boundary",
      t.shown
    );
  }
  {
    // The provider fails after a tool call: the text and the tool rows stay,
    // and the founder gets the error text (no row left streaming)
    const t = await chatTurn([[{ text: "Checking." }, { call: "c1", tool: "listTasks" }], [{ error: "Overloaded" }]]);
    ok(!t.rows.some((r) => r.type === "streaming"), "provider error after a tool call: nothing left streaming", t.rows);
    ok(
      eq(t.shown.slice(1, 4), ["assistant: Checking.", "tool_call listTasks c1", "tool_result listTasks c1"]) && /something went wrong/i.test(t.shown[t.shown.length - 1]),
      "provider error after a tool call: the text and the tool stay, then the error text",
      t.shown
    );
  }
  {
    const t = await chatTurn([[{ error: "Overloaded" }]]);
    ok(t.shown.length === 2 && /something went wrong/i.test(t.shown[1]) && !t.rows.some((r) => r.type === "streaming"), "provider error before anything: one error reply", t.shown);
  }
  {
    // A tool the model made up fails: its result row carries the error
    const t = await chatTurn([[{ call: "c9", tool: "noSuchTool" }], [{ text: "That didn't work." }]]);
    const res = t.rows.find((r) => r.type === "tool_result");
    const parsed = res ? JSON.parse(res.content) : null;
    ok(parsed && parsed.callId === "c9" && parsed.result && parsed.result.error, "a failed tool call gets a result row with its error", t.rows);
    ok(t.events.some((e) => e.t === "r" && e.id === "c9" && e.result?.error), "and the stream sends it as its result", t.events);
    ok(t.shown[t.shown.length - 1] === "assistant: That didn't work.", "the text after it is kept", t.shown);
  }
  {
    const t = await chatTurn([[{ call: "c1", tool: "listTasks" }], [{ text: "Done." }]]);
    ok(
      eq(t.shown, ["user: How are my tasks?", "tool_call listTasks c1", "tool_result listTasks c1", "assistant: Done."]) && t.reply === "Done.",
      "no empty message when the turn starts with a tool call",
      t.shown
    );
  }

  console.log("a task run");
  {
    const co = companySql();
    const db = d1(mainDb());
    const model = new MockLanguageModelV3({
      modelId: "mock",
      doGenerate: [
        { content: [{ type: "text", text: "First I look at the tasks." }, { type: "tool-call", toolCallId: "k1", toolName: "listTasks", input: "{}" }], finishReason: finish("tool-calls"), usage, warnings: [] },
        { content: [{ type: "text", text: "Done: nothing to do." }], finishReason: finish("stop"), usage, warnings: [] }
      ] as any
    });
    const run = await executeOperatorTask(
      { sql: co.sql, db, companyId: "co1", companySlug: "acme", companyName: "Acme Kites", resendApiKey: "", anthropicApiKey: "", subscriptionActive: true, paidSubscriber: true, toolScope: "admin_read" } as unknown as OperatorContext,
      "t1", "Look at the tasks", "", { model }
    );
    const rows = co.db.prepare("SELECT type, content FROM chat_message WHERE task_id = 't1' ORDER BY created_at ASC, rowid ASC").all() as any[];
    const shown = rows.map((r: any) => (r.type === "message" ? r.content : `${r.type} ${JSON.parse(r.content).tool} ${JSON.parse(r.content).callId ?? "-"}`));
    ok(eq(shown, ["First I look at the tasks.", "tool_call listTasks k1", "tool_result listTasks k1", "Done: nothing to do."]), "task log: text, call, result and text, in order, with the call id", shown);
    ok(run.text === "First I look at the tasks.\n\nDone: nothing to do.", "the run's text is every text part", run.text);
  }

  console.log(failures ? `\n${failures} check(s) failed` : "\nall chat checks passed");
  if (failures) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
