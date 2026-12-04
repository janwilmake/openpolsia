// The chat's rows (chat_message in the company DO): how an AI run is
// stored, and how the dashboard reads them back.
//
// - One order for every row: chatAt() gives the next created_at, after
//   every row stored so far, so ORDER BY created_at is the order things
//   happened in, across chat turns, tasks, support turns and notes, and
//   "rows after <created_at>" never misses one (the dashboard's cursor).
// - chatRunWriter stores one run as it happens: each text part (before,
//   between and after tool calls) its own message, each tool call and each
//   result its own row with the call id. Rows carry the run's id (run_id):
//   a chat turn's rows, the founder's message included, and a task run's.
//   A chat turn has a "streaming" placeholder while it runs: the text part
//   being written; a run is running while it has one.
// - Sizes: a tool input or result is stored up to 64 KB of JSON (a bigger
//   one is cut and marked truncated), a text part up to 256 KB, so a write
//   never fails on the Durable Object's 2 MB row limit. A write that fails
//   anyway is logged and doesn't stop the run.
// - The chat list cuts a tool row's input or result over 1,500 characters
//   (listRow); the dashboard fetches the whole row when it is opened.
// - ChatTurnLock: one chat turn at a time per company.
import { redactSecrets } from "./repos";
import { chatAt } from "./chat-at";

type Sql = { exec(query: string, ...args: any[]): any };

/** Indexes for the chat's reads (after the run_id column exists). */
export const CHAT_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS chat_message_at ON chat_message(created_at);
  CREATE INDEX IF NOT EXISTS chat_message_type_at ON chat_message(type, created_at);
  CREATE INDEX IF NOT EXISTS chat_message_task_at ON chat_message(task_id, created_at);
`;

export { chatAt };

/** The newest created_at of any chat row (the dashboard's cursor). */
export function chatLast(sql: Sql): string {
  const r = [...sql.exec("SELECT MAX(created_at) AS at FROM chat_message")][0] as any;
  return r?.at ? String(r.at) : "";
}

/** The runs being written now (they have a placeholder). */
export function runningRuns(sql: Sql): string[] {
  return ([...sql.exec("SELECT DISTINCT run_id FROM chat_message WHERE type = 'streaming' AND run_id IS NOT NULL AND created_at > ?", liveSince())] as any[]).map((r) => String(r.run_id));
}

export const STORED_MAX = 64 * 1024;
export const TEXT_MAX = 256 * 1024;

/** A tool input or result as stored: secrets redacted (repos.ts), at most
 *  64 KB of JSON; a bigger one is { truncated, length, start }. */
export function storedValue(v: unknown): unknown {
  if (v === undefined) return undefined;
  let s: string;
  try {
    s = JSON.stringify(v) ?? "null";
  } catch {
    s = JSON.stringify(String(v));
  }
  s = redactSecrets(s);
  if (s.length <= STORED_MAX) {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }
  return { truncated: true, length: s.length, start: s.slice(0, STORED_MAX - 4096) };
}

function storedText(text: string): string {
  return text.length <= TEXT_MAX ? text : text.slice(0, TEXT_MAX) + "\n\n(The rest was too long to store.)";
}

/** A tool's failure as its result: { error }. */
export function toolErrorResult(error: unknown): { error: string } {
  return { error: String((error as any)?.message ?? error).slice(0, 1000) };
}

export interface ChatRunOptions {
  /** A task run's rows */
  taskId?: string | null;
  /** The run's id (made when left out) */
  runId?: string;
  /** "support": a turn from the admin API */
  source?: string | null;
}

/** A note line in the chat, as the founder adding a key gets one
 *  (secrets.ts): an assistant message "(Note: ...)", so the founder sees it
 *  and the company AI has it in its history (buildChatHistory). source
 *  "mcp": what an outside agent did (mcp-tools.ts). False when it couldn't
 *  be stored (logged; the action itself stands). */
export function chatNote(sql: Sql, text: string, source: string | null = null): boolean {
  try {
    sql.exec(
      "INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'assistant', ?, ?, ?)",
      crypto.randomUUID(),
      `(Note: ${text})`,
      source,
      chatAt(sql)
    );
    return true;
  } catch (e) {
    console.error("chat note not stored", String((e as any)?.message ?? e).slice(0, 200));
    return false;
  }
}

/** Stores one run in order (see the top of this file). A chat turn calls
 *  start() for its placeholder and finish() at the end, whatever happened. */
export function chatRunWriter(sql: Sql, o: ChatRunOptions = {}) {
  const runId = o.runId ?? crypto.randomUUID();
  const taskId = o.taskId ?? null;
  const source = o.source ?? null;
  const texts: string[] = [];
  const errors: string[] = [];
  /** The placeholder: the open text part of a chat turn */
  let segId: string | null = null;
  let seg = "";
  let saved = 0;

  const exec = (query: string, ...args: any[]): boolean => {
    try {
      sql.exec(query, ...args);
      return true;
    } catch (e) {
      const msg = String((e as any)?.message ?? e).slice(0, 300);
      console.error("chat row not stored", runId, msg);
      errors.push(msg);
      return false;
    }
  };
  const insert = (type: string, content: string) =>
    exec(
      "INSERT INTO chat_message (id, role, type, content, task_id, source, run_id, created_at) VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?)",
      crypto.randomUUID(), type, content, taskId, source, runId, chatAt(sql)
    );
  const toolRow = (type: "tool_call" | "tool_result", tool: string, callId: string, key: "input" | "result", value: unknown) => {
    const stored = storedValue(value);
    if (!insert(type, JSON.stringify({ tool, [key]: stored, callId }))) {
      // Still one row, so the call isn't left waiting for its result
      insert(type, JSON.stringify({ tool, [key]: { error: "This step couldn't be stored." }, callId }));
    }
    return stored;
  };

  const w = {
    runId,
    /** Writes that failed (logged; the run goes on) */
    errors,
    /** Every text part so far, joined (the reply as emailed, a task's text) */
    get text() {
      return texts.join("\n\n");
    },
    /** A chat turn begins: its placeholder (the turn is running) */
    start() {
      segId = crypto.randomUUID();
      if (!exec("INSERT INTO chat_message (id, role, type, content, source, run_id, created_at) VALUES (?, 'assistant', 'streaming', '', ?, ?, ?)", segId, source, runId, chatAt(sql))) segId = null;
    },
    /** A whole text part (a task step, a support turn) */
    addText(text: string) {
      if (!text.trim()) return;
      texts.push(text);
      insert("message", storedText(text));
    },
    /** A streamed delta of the open text part (saved every 200 characters) */
    textDelta(delta: string) {
      seg += delta;
      if (segId && seg.length - saved >= 200 && seg.length <= TEXT_MAX) {
        exec("UPDATE chat_message SET content = ? WHERE id = ?", seg, segId);
        saved = seg.length;
      }
    },
    /** Ends the open text part: stored as a message when it has text, and a
     *  new placeholder follows; at the end (`final`) none is left. */
    closeText(final: boolean) {
      const text = seg;
      seg = "";
      saved = 0;
      if (!segId) {
        w.addText(text);
        return;
      }
      const id = segId;
      if (text.trim()) {
        texts.push(text);
        segId = null;
        if (!exec("UPDATE chat_message SET type = 'message', content = ?, created_at = ? WHERE id = ?", storedText(text), chatAt(sql), id)) {
          exec("DELETE FROM chat_message WHERE id = ?", id);
        }
        if (!final) w.start();
      } else if (final) {
        segId = null;
        exec("DELETE FROM chat_message WHERE id = ?", id);
      }
    },
    /** A tool call; returns the input as stored */
    toolCall(callId: string, tool: string, input: unknown) {
      w.closeText(false);
      return toolRow("tool_call", tool, callId, "input", input);
    },
    /** A tool's result (or { error }); returns it as stored */
    toolResult(callId: string, tool: string, result: unknown) {
      return toolRow("tool_result", tool, callId, "result", result);
    },
    /** A finished step (generateText): its parts in order */
    step(content: unknown[]) {
      let text = "";
      for (const part of content as any[]) {
        if (part.type === "text") {
          text += part.text;
          continue;
        }
        if (part.type !== "tool-call" && part.type !== "tool-result" && part.type !== "tool-error") continue;
        w.addText(text);
        text = "";
        if (part.type === "tool-call") w.toolCall(part.toolCallId, part.toolName, part.input);
        else if (part.type === "tool-result") w.toolResult(part.toolCallId, part.toolName, part.output);
        else w.toolResult(part.toolCallId, part.toolName, toolErrorResult(part.error));
      }
      w.addText(text);
    },
    /** The run ended: the open text part stored, no placeholder left */
    finish() {
      w.closeText(true);
    }
  };
  return w;
}

export const LIST_VALUE_MAX = 1500;

/** A row for the chat list or a task log: a tool row's input or result
 *  over 1,500 characters is cut to { cut, start } and the row marked `cut`
 *  (GET /chat/rows gives the whole row). */
export function listRow<T extends { type?: unknown; content?: unknown }>(r: T): T & { cut?: true } {
  if ((r.type !== "tool_call" && r.type !== "tool_result") || String(r.content ?? "").length <= LIST_VALUE_MAX) return r;
  let p: any;
  try {
    p = JSON.parse(String(r.content));
  } catch {
    return { ...r, content: JSON.stringify({ result: { cut: true, start: String(r.content).slice(0, LIST_VALUE_MAX) } }), cut: true };
  }
  if (!p || typeof p !== "object") return r;
  let cut = false;
  for (const k of ["input", "result"]) {
    if (!(k in p)) continue;
    const s = JSON.stringify(p[k]) ?? "";
    if (s.length > LIST_VALUE_MAX) {
      p[k] = { cut: true, start: s.slice(0, LIST_VALUE_MAX) };
      cut = true;
    }
  }
  return cut ? { ...r, content: JSON.stringify(p), cut: true } : r;
}

/** Rows the chat shows. */
export const CHAT_TYPES = "type IN ('message', 'tool_call', 'tool_result')";

/** Whole rows by id (GET /chat/rows: an item opened on the dashboard or
 *  the Tasks page): at most 10, and only rows the chat shows. */
export function chatRowsById(sql: Sql, ids: string[]): { id: string; type: string; content: string }[] {
  const want = ids.filter(Boolean).slice(0, 10);
  if (!want.length) return [];
  return [...sql.exec(`SELECT id, type, content FROM chat_message WHERE ${CHAT_TYPES} AND id IN (${want.map(() => "?").join(",")})`, ...want)] as any[];
}

/** The longest a chat turn may take: its model stream is stopped then
 *  (runOperator), and the turn lock lets go a little later. A placeholder
 *  older than TURN_LOCK_MS counts as not running (a turn that hung). */
export const TURN_MAX_MS = 12 * 60 * 1000;
export const TURN_LOCK_MS = 15 * 60 * 1000;

/** A placeholder younger than the lock limit: its turn still runs. */
function liveSince(): string {
  return new Date(Date.now() - TURN_LOCK_MS).toISOString();
}

/** Ends every placeholder (a restart, or a turn past its limit): its text
 *  so far stays as a message, an empty one goes. */
export function settleRunning(sql: Sql) {
  sql.exec("DELETE FROM chat_message WHERE type = 'streaming' AND TRIM(content) = ''");
  for (const r of [...sql.exec("SELECT id FROM chat_message WHERE type = 'streaming'")] as any[]) {
    sql.exec("UPDATE chat_message SET type = 'message', created_at = ? WHERE id = ?", chatAt(sql), r.id);
  }
}

/** One page of the chat: the newest `limit` rows, or those before a row
 *  (`before`: its created_at, `beforeId`: its id; rows of an old run may
 *  share one created_at, so the id breaks ties), or every row after `after`
 *  (the dashboard's cursor; `reset` when there are too many: load the
 *  newest page again). Rows are in (created_at, id) order. Plus whether a
 *  turn runs, its text so far, the running runs and the cursor. */
export function chatPage(sql: Sql, q: { after?: string | null; before?: string | null; beforeId?: string | null; limit?: number }) {
  const limit = Math.max(1, Math.min(500, Math.floor(q.limit || 150)));
  let rows: any[];
  let more = false;
  let reset = false;
  if (q.after) {
    rows = [...sql.exec(`SELECT * FROM chat_message WHERE ${CHAT_TYPES} AND created_at > ? ORDER BY created_at ASC, id ASC LIMIT 501`, q.after)];
    if (rows.length > 500) {
      reset = true;
      rows = [];
    }
  } else {
    rows = q.before
      ? [...sql.exec(
          `SELECT * FROM chat_message WHERE ${CHAT_TYPES} AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
          q.before, q.before, q.beforeId ?? "", limit + 1
        )]
      : [...sql.exec(`SELECT * FROM chat_message WHERE ${CHAT_TYPES} ORDER BY created_at DESC, id DESC LIMIT ?`, limit + 1)];
    more = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  }
  const streaming = [...sql.exec(
    "SELECT content FROM chat_message WHERE type = 'streaming' AND created_at > ? ORDER BY created_at DESC LIMIT 1",
    liveSince()
  )][0] as any;
  return {
    messages: rows.map(listRow),
    more,
    reset,
    running: !!streaming,
    streaming: streaming ? String(streaming.content || "") : "",
    runs: runningRuns(sql),
    last: chatLast(sql)
  };
}

/** One chat turn at a time per company: a second waits (an email) or is
 *  turned away (the dashboard). A turn that never ends lets go after
 *  `maxHoldMs`, and onExpire runs (the DO ends its placeholders). */
export class ChatTurnLock {
  private held: Promise<void> | null = null;
  constructor(private maxHoldMs = TURN_LOCK_MS, private onExpire?: () => void) {}
  get busy(): boolean {
    return this.held !== null;
  }
  /** The lock now, or null while a turn runs. Call the result once to let go. */
  tryTake(): (() => void) | null {
    if (this.held) return null;
    let done: () => void = () => {};
    const held = new Promise<void>((r) => (done = r));
    this.held = held;
    let released = false;
    const timer: any = setTimeout(() => {
      if (released) return;
      release();
      try {
        this.onExpire?.();
      } catch (e) {
        console.error("chat lock expiry failed", String((e as any)?.message ?? e).slice(0, 200));
      }
    }, this.maxHoldMs);
    // (Node: the timer alone doesn't keep the process alive)
    timer?.unref?.();
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      if (this.held === held) this.held = null;
      done();
    };
    return release;
  }
  /** Waits (at most waitMs) for the running turn, then takes the lock. */
  async take(waitMs: number): Promise<(() => void) | null> {
    const until = Date.now() + waitMs;
    for (;;) {
      const release = this.tryTake();
      if (release) return release;
      const left = until - Date.now();
      if (left <= 0) return null;
      let t: any;
      await Promise.race([this.held, new Promise((r) => (t = setTimeout(r, left)))]);
      clearTimeout(t);
    }
  }
}
