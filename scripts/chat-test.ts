// Checks for what a chat turn and a task run store (no Cloudflare, no AI
// provider): node scripts/check.mjs chat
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
// - a turn that can't start leaves nothing running and answers with the
//   error text (M2)
// - one chat turn at a time (ChatTurnLock), and the history only has
//   finished turns (L3)
// - sizes: a 3 MB tool result is stored cut to 64 KB and marked; a write
//   that fails is logged and the run goes on (L8)
// - the chat list: newest page, older pages, rows after the cursor, tool
//   rows cut in the list; one order across writers (M1, L9)
// - support turns stored in order with call ids; the task log of the last
//   run, paired by call id (L5, L6)
// - paging over rows that share a timestamp; a placeholder past the turn
//   limit isn't running and is ended; a model stream that never ends is
//   stopped; rows by id are only rows the chat shows
// Runs with Node's SQLite standing in for D1 and the Durable Object's SQL,
// and a mock language model (ai/test).
import { DatabaseSync } from "node:sqlite";
import { MockLanguageModelV3 } from "ai/test";
import { runOperator, executeOperatorTask, errorTurn, type OperatorContext } from "../src/llm-operator";
import { chatAt, chatPage, chatRowsById, chatRunWriter, ChatTurnLock, listRow, runningRuns, settleRunning, LIST_VALUE_MAX, STORED_MAX, TURN_LOCK_MS } from "../src/chat-log";
import { buildChatHistory, storeAdminTurn, taskLog } from "../src/admin-run";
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
    CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, source TEXT, run_id TEXT);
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
 *  message with the turn's run id, then runOperator (which stores its
 *  placeholder). Returns the NDJSON events, the stored chat, the reply, and
 *  what was there right after the turn started. `setup` runs first (e.g.
 *  a big task); `sql` replaces the DO's SQL as the AI sees it. */
async function chatTurn(steps: Part[][], o: { setup?: (co: ReturnType<typeof companySql>) => void; sql?: (s: any) => any; ctx?: Record<string, unknown> } = {}) {
  const co = companySql();
  o.setup?.(co);
  const db = d1(mainDb());
  co.sql.exec("INSERT INTO chat_message (id, role, content, run_id, created_at) VALUES ('u1', 'user', 'How are my tasks?', 'r1', ?)", chatAt(co.sql));
  let chatUpdates = 0;
  const ctx = {
    sql: o.sql ? o.sql(co.sql) : co.sql, db, companyId: "co1", companySlug: "acme", companyName: "Acme Kites", resendApiKey: "", anthropicApiKey: "",
    subscriptionActive: true, paidSubscriber: true, taskCreditsRemaining: 50, toolScope: "admin_read",
    onDataChange: (t: string) => void (t === "chat" && chatUpdates++)
  } as unknown as OperatorContext;
  // (getters kept as getters: one may throw when the AI's prompt is built)
  if (o.ctx) Object.defineProperties(ctx, Object.getOwnPropertyDescriptors(o.ctx));
  const out = runOperator(ctx, [{ role: "user", content: "How are my tasks?" }], { model: streamModel(steps), runId: "r1" });
  const atStart = { running: runningRuns(co.sql), history: buildChatHistory(co.sql) };
  const body = await out.response.text();
  const reply = await out.reply;
  const events = body.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const rows = co.db.prepare("SELECT id, role, type, content, run_id FROM chat_message WHERE task_id IS NULL ORDER BY created_at ASC, rowid ASC").all() as any[];
  const shown = rows
    .filter((r) => r.type !== "streaming")
    .map((r) => (r.type === "message" ? `${r.role}: ${r.content}` : `${r.type} ${JSON.parse(r.content).tool} ${JSON.parse(r.content).callId ?? "-"}`));
  return { events, rows, shown, reply, chatUpdates, co, atStart };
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

  console.log("one turn at a time, history from finished turns (L3)");
  {
    const t = await chatTurn([[{ text: "Done." }]]);
    ok(eq(t.atStart.running, ["r1"]), "a running turn has its placeholder (its run is running)", t.atStart);
    ok(t.atStart.history.length === 0, "a turn that still runs is left out of the history, its founder message included", t.atStart.history);
    ok(eq(buildChatHistory(t.co.sql), [{ role: "user", content: "How are my tasks?" }, { role: "assistant", content: "Done." }]), "once it ended it is in the history");
    ok(t.rows.every((r) => r.run_id === "r1"), "every row of the turn carries its run id", t.rows);
    const lock = new ChatTurnLock();
    const first = lock.tryTake();
    ok(!!first && lock.busy && lock.tryTake() === null, "the chat lock: a second turn is turned away while one runs");
    const t0 = Date.now();
    ok((await lock.take(50)) === null && Date.now() - t0 >= 40, "an email turn waits, and gives up after its wait");
    const waiting = lock.take(5000);
    setTimeout(() => first!(), 30);
    const second = await waiting;
    ok(!!second && lock.busy, "a waiting turn starts once the running one ends");
    second!();
    second!();
    ok(!lock.busy && !!lock.tryTake(), "letting go twice is harmless; then the chat is free");
    const quick = new ChatTurnLock(30);
    quick.tryTake();
    await new Promise((r) => setTimeout(r, 60));
    ok(!quick.busy, "a turn that never ends lets go after its maximum time");
  }

  console.log("a turn that can't start (M2)");
  {
    const t = await chatTurn([[{ text: "never" }]], {
      ctx: {
        get companyName(): string {
          throw new Error("prompt failed");
        }
      }
    });
    ok(!t.rows.some((r) => r.type === "streaming"), "nothing is left running", t.rows);
    ok(t.shown[t.shown.length - 1].startsWith("assistant: Sorry, something went wrong") && /something went wrong/i.test(t.reply), "the founder gets the error text as reply", t.shown);
    ok(t.events.length === 1 && /something went wrong/i.test(t.events[0].v), "and the stream says so", t.events);
    ok(t.rows.every((r) => r.run_id === "r1"), "the error reply belongs to the turn", t.rows);
    const co = companySql();
    const e = errorTurn(co.sql, "r9");
    ok((await e.reply).startsWith("Sorry") && runningRuns(co.sql).length === 0 && (co.db.prepare("SELECT COUNT(*) AS n FROM chat_message WHERE run_id = 'r9' AND type = 'message'").get() as any).n === 1, "errorTurn: one finished reply, nothing running");
  }

  console.log("sizes and failed writes (L8)");
  {
    const big = "x".repeat(3 * 1024 * 1024);
    const t = await chatTurn([[{ call: "c1", tool: "listTasks" }], [{ text: "That's a long one." }]], {
      setup: (co) => co.sql.exec("INSERT INTO task (id, title, description, created_at) VALUES ('t1', 'Big', ?, '2026-11-30')", big)
    });
    const res = t.rows.find((r) => r.type === "tool_result");
    const parsed = res ? JSON.parse(res.content) : null;
    ok(res && res.content.length <= STORED_MAX + 1024 && parsed.result.truncated === true && parsed.result.length > 3e6 && parsed.callId === "c1", "a 3 MB tool result is stored cut to 64 KB, marked truncated", res && res.content.length);
    const r = t.events.find((e) => e.t === "r");
    ok(r && r.result.truncated === true && JSON.stringify(r).length < STORED_MAX + 1024, "the stream sends it cut the same way");
    ok(t.reply === "That's a long one.", "the run goes on");
    const list = listRow(res);
    ok((list as any).cut === true && list.content.length < 2 * LIST_VALUE_MAX && JSON.parse(list.content).callId === "c1", "the chat list cuts it further; the row says so (the dashboard fetches it when opened)", list.content.length);
  }
  {
    // A write that fails: logged, a short row instead, and the run goes on
    let failedOnce = false;
    const t = await chatTurn([[{ text: "Let me look." }, { call: "c1", tool: "listTasks" }], [{ text: "Nothing to do." }]], {
      sql: (s) => ({
        exec(q: string, ...args: any[]) {
          if (!failedOnce && /INSERT INTO chat_message/.test(q) && args.includes("tool_result")) {
            failedOnce = true;
            throw new Error("SQLITE_TOOBIG");
          }
          return s.exec(q, ...args);
        }
      })
    });
    const res = t.rows.find((r) => r.type === "tool_result");
    ok(failedOnce && res && JSON.parse(res.content).result.error && JSON.parse(res.content).callId === "c1", "a failed write: the call still gets a result row (saying it couldn't be stored)", t.rows);
    ok(t.reply === "Let me look.\n\nNothing to do." && !t.rows.some((r) => r.type === "streaming"), "and the run finishes normally", t.reply);
  }

  console.log("the chat list (M1)");
  {
    const co = companySql();
    for (let i = 0; i < 12; i++) co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES (?, 'user', ?, ?)", "m" + i, "message " + i, chatAt(co.sql));
    const first = chatPage(co.sql, { limit: 5 });
    ok(eq(first.messages.map((r: any) => r.id), ["m7", "m8", "m9", "m10", "m11"]) && first.more && !first.running, "the newest page first, and whether there is more", first.messages.map((r: any) => r.id));
    const older = chatPage(co.sql, { before: first.messages[0].created_at, limit: 5 });
    ok(eq(older.messages.map((r: any) => r.id), ["m2", "m3", "m4", "m5", "m6"]) && older.more, "older rows before the first one shown");
    co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES ('m12', 'user', 'new', ?)", chatAt(co.sql));
    const after = chatPage(co.sql, { after: first.last });
    ok(eq(after.messages.map((r: any) => r.id), ["m12"]) && after.last > first.last, "after the cursor: only the new row", after.messages);
    ok(chatPage(co.sql, { after: after.last }).messages.length === 0, "nothing new: nothing sent");
    // A text part finished after the cursor shows up after it, though its placeholder was older
    const log = chatRunWriter(co.sql, { runId: "rx" });
    log.start();
    const mid = chatPage(co.sql, { after: after.last });
    ok(mid.running && eq(mid.runs, ["rx"]) && mid.messages.length === 0, "a running turn: running, its run, no rows yet");
    log.textDelta("Hello");
    log.finish();
    const end = chatPage(co.sql, { after: mid.last });
    ok(end.messages.length === 1 && end.messages[0].content === "Hello" && !end.running, "its finished text comes after the cursor", end);
  }
  {
    // One order across writers: a task and a chat turn writing in the same millisecond
    const co = companySql();
    const a = chatRunWriter(co.sql, { runId: "a", taskId: "t1" });
    const b = chatRunWriter(co.sql, { runId: "b" });
    for (let i = 0; i < 20; i++) (i % 2 ? a : b).addText("x" + i);
    const ats = (co.db.prepare("SELECT created_at FROM chat_message ORDER BY rowid").all() as any[]).map((r) => r.created_at);
    ok(ats.every((v, i) => i === 0 || v > ats[i - 1]), "every row is after the one stored before it, whoever wrote it (L9)");
  }

  console.log("support turns and task logs (L5, L6)");
  {
    const co = companySql();
    storeAdminTurn(co.sql, "Check the site", {
      text: "Looking.\n\nAll good.", toolCalls: [], model: "m", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, durationMs: 0, steps: 2,
      finishReason: "stop", errors: [], tools: [],
      parts: [
        [{ type: "text", text: "Looking." }, { type: "tool-call", toolCallId: "s1", toolName: "listApps", input: {} }, { type: "tool-result", toolCallId: "s1", toolName: "listApps", output: { apps: [] } }],
        [{ type: "text", text: "All good." }]
      ]
    } as any);
    const rows = co.db.prepare("SELECT role, type, content, source, run_id FROM chat_message ORDER BY created_at").all() as any[];
    const shown = rows.map((r) => (r.type === "message" ? `${r.role}: ${r.content}` : `${r.type} ${JSON.parse(r.content).callId}`));
    ok(eq(shown, ["user: Check the site", "assistant: Looking.", "tool_call s1", "tool_result s1", "assistant: All good."]) && rows.every((r) => r.source === "support" && r.run_id === rows[0].run_id), "a stored support turn: in order, call ids, one run, marked support", shown);
  }
  {
    const row = (type: string, content: unknown, run_id: string | null) => ({ type, content: typeof content === "string" ? content : JSON.stringify(content), run_id });
    const log = taskLog([
      row("tool_call", { tool: "readFile", input: { path: "old" } }, null),
      row("message", "Old run.", null),
      row("tool_call", { tool: "readFile", input: { path: "a" }, callId: "k1" }, "run2"),
      row("tool_call", { tool: "readFile", input: { path: "b" }, callId: "k2" }, "run2"),
      row("tool_result", { tool: "readFile", result: "B", callId: "k2" }, "run2"),
      row("tool_result", { tool: "readFile", result: "A", callId: "k1" }, "run2"),
      row("message", "New run.", "run2")
    ]);
    ok(log.text === "New run." && log.toolCalls.length === 2 && (log.toolCalls[0].input as any).path === "a" && log.toolCalls[0].result === "A" && log.toolCalls[1].result === "B", "task log: the last run only, results paired by call id", log);
    ok(!JSON.stringify(log).includes("callId"), "task log: the admin API's shape is unchanged");
  }


  console.log("review fixes: tied rows, hung turns, rows by id");
  {
    // An old task run stored 6 rows with one timestamp: paging across them
    // loses none and repeats none
    const co = companySql();
    co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES ('a0', 'user', 'before', '2026-01-01T00:00:00.000Z')");
    for (let i = 1; i <= 6; i++) co.sql.exec("INSERT INTO chat_message (id, role, content, task_id, created_at) VALUES (?, 'assistant', ?, 't1', '2026-01-01T00:00:01.000Z')", "t" + i, "part " + i);
    co.sql.exec("INSERT INTO chat_message (id, role, content, created_at) VALUES ('z9', 'user', 'after', '2026-01-01T00:00:02.000Z')");
    const seen: string[] = [];
    let page = chatPage(co.sql, { limit: 4 });
    seen.unshift(...page.messages.map((r: any) => r.id));
    while (page.more) {
      const first = page.messages[0] as any;
      page = chatPage(co.sql, { before: first.created_at, beforeId: first.id, limit: 4 });
      seen.unshift(...page.messages.map((r: any) => r.id));
    }
    ok(eq(seen, ["a0", "t1", "t2", "t3", "t4", "t5", "t6", "z9"]), "paging over 6 rows with one timestamp: every row once, in order", seen);
  }
  {
    // A placeholder past the lock limit counts as not running, and ends
    const co = companySql();
    const old = new Date(Date.now() - TURN_LOCK_MS - 60000).toISOString();
    co.sql.exec("INSERT INTO chat_message (id, role, type, content, run_id, created_at) VALUES ('p1', 'assistant', 'streaming', 'half a reply', 'rh', ?)", old);
    co.sql.exec("INSERT INTO chat_message (id, role, type, content, run_id, created_at) VALUES ('p2', 'assistant', 'streaming', '', 'rh2', ?)", old);
    const page = chatPage(co.sql, {});
    ok(!page.running && page.runs.length === 0, "a placeholder older than the turn limit isn't running (the dashboard can send again)", page);
    settleRunning(co.sql);
    const rows = co.db.prepare("SELECT id, type FROM chat_message ORDER BY created_at").all() as any[];
    ok(eq(rows, [{ id: "p1", type: "message" }]), "ending placeholders: text so far kept as a message, an empty one removed", rows);
    let expired = 0;
    const lock = new ChatTurnLock(20, () => void expired++);
    lock.tryTake();
    await new Promise((r) => setTimeout(r, 60));
    ok(expired === 1 && !lock.busy, "a turn past the lock limit: the lock lets go and its placeholders are ended (onExpire)");
  }
  {
    // A model stream that never ends: stopped at the limit, the turn ends
    const co = companySql();
    co.sql.exec("INSERT INTO chat_message (id, role, content, run_id, created_at) VALUES ('u1', 'user', 'hi', 'rt', ?)", chatAt(co.sql));
    const hung = new MockLanguageModelV3({
      modelId: "mock",
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            c.enqueue({ type: "text-start", id: "t" });
            c.enqueue({ type: "text-delta", id: "t", delta: "Working on it" });
          }
        })
      }) as any
    });
    const ctx = { sql: co.sql, db: d1(mainDb()), companyId: "co1", companySlug: "acme", companyName: "Acme", resendApiKey: "", anthropicApiKey: "", subscriptionActive: true, toolScope: "admin_read" } as unknown as OperatorContext;
    const t0 = Date.now();
    const out = runOperator(ctx, [{ role: "user", content: "hi" }], { model: hung, runId: "rt", maxMs: 50, graceMs: 50 });
    const reply = await Promise.race([out.reply, new Promise<string>((r) => setTimeout(() => r("(still running)"), 3000))]);
    ok(/Working on it/.test(reply) && /took too long, so I stopped here/.test(reply) && !/something went wrong/i.test(reply) && Date.now() - t0 < 3000, "a stream that never ends: stopped at its limit; what it wrote stays, then \"This took too long, so I stopped here\"", reply);
    ok(runningRuns(co.sql).length === 0 && !(co.db.prepare("SELECT COUNT(*) AS n FROM chat_message WHERE type = 'streaming'").get() as any).n, "and no placeholder is left");
  }
  {
    const co = companySql();
    co.sql.exec("INSERT INTO chat_message (id, role, type, content, created_at) VALUES ('m1', 'assistant', 'tool_result', '{}', ?)", chatAt(co.sql));
    co.sql.exec("INSERT INTO chat_message (id, role, type, content, task_id, created_at) VALUES ('e1', 'assistant', 'error', 'secret stack', 't1', ?)", chatAt(co.sql));
    co.sql.exec("INSERT INTO chat_message (id, role, type, content, created_at) VALUES ('s1', 'assistant', 'streaming', 'x', ?)", chatAt(co.sql));
    const got = chatRowsById(co.sql, ["m1", "e1", "s1", "", "nope"]).map((r) => r.id);
    ok(eq(got, ["m1"]), "rows by id: only rows the chat shows (no error or placeholder rows)", got);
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
  finished = true;
  if (failures) process.exit(1);
}

// Node ends quietly when nothing is left to wait for: that is a failure here
let finished = false;
process.on("exit", (code) => {
  if (!finished && code === 0) {
    console.log("FAIL the checks stopped before the end");
    process.exitCode = 1;
  }
});

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
