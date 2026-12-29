// The company's log (the companyLog tool): what someone meant to do, what
// was done, and how it turned out. In the company's own object (SQLite),
// never in D1: kept for as long as the company is (entries are small and
// capped a day), in the account export, gone with the company.
//
// Only an AI writes it, on purpose (the tool's text says when): nothing of
// the platform adds an entry by itself. A sign-up isn't a fact about the
// founder's work (the first one may be the founder), so only the one who
// worked says what it was for.
//
// Each entry has who (the account behind the call) and mode: "founder"
// (the owner in a chat), "teammate" (someone in the team in a chat),
// "engine" (an unattended run on the owner's own connection: a routine, a
// scheduled task, an agent) or "pass" (a one-time pass over companies,
// counted nowhere). What it was for and what was done never change after
// it is added; a resolve sets the result, adds to the note and records
// who resolved it: its author, an admin or the owner.
// Momentum: per ISO week, the entries done by the founder and team, and
// those done by the engine (pushMomentum writes both to D1).
import { isoWeek, saveMomentum, weekStart, type Momentum } from "./company-context";
import { ensureLog } from "./company-log-table";

export { LOG_SQL, ensureLog } from "./company-log-table";



export const LOG_MODES = ["founder", "teammate", "engine", "pass"] as const;
export type LogMode = (typeof LOG_MODES)[number];
export const LOG_RESULTS = ["pending", "done", "failed", "dropped"] as const;
export type LogResult = (typeof LOG_RESULTS)[number];

export const INTENTION_MAX = 300;
export const DID_MAX = 500;
export const NOTE_MAX = 300;
/** A note with what each resolve added, at most */
const NOTES_MAX = 1000;
/** Entries a company may get in one UTC day (a loop can't fill it) */
export const LOG_PER_DAY = 100;
/** What the readers show: the latest */
export const LOG_SHOWN = 10;

export interface LogEntry {
  id: number;
  at: string;
  who: string;
  mode: LogMode;
  intention: string;
  did: string;
  result: LogResult;
  note: string | null;
  updatedAt: string;
  /** Who set the result later (resolve), when anyone did */
  resolvedBy: string | null;
}

type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> & { toArray?: () => unknown[]; rowsWritten?: number } };

const rows = (sql: Sql, q: string, ...a: unknown[]): Record<string, unknown>[] => [...sql.exec(q, ...a)] as Record<string, unknown>[];
const oneLine = (v: unknown): string => String(v ?? "").replace(/\s+/g, " ").trim();
const iso = (ms: number) => new Date(ms).toISOString();

const entryOf = (r: Record<string, unknown>): LogEntry => ({
  id: Number(r.id),
  at: String(r.at),
  who: String(r.who),
  mode: String(r.mode) as LogMode,
  intention: String(r.intention),
  did: String(r.did ?? ""),
  result: String(r.result) as LogResult,
  note: r.note === null || r.note === undefined ? null : String(r.note),
  updatedAt: String(r.updated_at),
  resolvedBy: r.resolved_by === null || r.resolved_by === undefined ? null : String(r.resolved_by)
});

const isResult = (v: unknown): v is LogResult => (LOG_RESULTS as readonly unknown[]).includes(v);

function text(name: string, v: unknown, max: number, need = false): string | { error: string } {
  if (v !== undefined && v !== null && typeof v !== "string") return { error: `${name}: text.` };
  const s = oneLine(v);
  if (need && !s) return { error: `${name} is needed.` };
  if (s.length > max) return { error: `${name}: ${s.length} characters, at most ${max}.` };
  return s;
}

/** Add an entry. result: default done when did is given, else pending. */
export function addEntry(
  sql: Sql,
  e: { who: string; mode: LogMode; intention: unknown; did?: unknown; result?: unknown; note?: unknown },
  now = Date.now()
): LogEntry | { error: string } {
  ensureLog(sql);
  const intention = text("intention", e.intention, INTENTION_MAX, true);
  if (typeof intention !== "string") return intention;
  const did = text("did", e.did, DID_MAX);
  if (typeof did !== "string") return did;
  const note = text("note", e.note, NOTE_MAX);
  if (typeof note !== "string") return note;
  if (e.result !== undefined && e.result !== null && !isResult(e.result)) return { error: `result: one of ${LOG_RESULTS.join(", ")}.` };
  const result: LogResult = isResult(e.result) ? e.result : did ? "done" : "pending";
  const today = iso(now).slice(0, 10);
  const n = Number(rows(sql, "SELECT COUNT(*) AS n FROM company_log WHERE at >= ?", today)[0]?.n) || 0;
  if (n >= LOG_PER_DAY) return { error: `This company's log took ${LOG_PER_DAY} entries today: one entry per chat that decided or changed something is enough. Nothing was added.` };
  const at = iso(now);
  const r = rows(
    sql,
    "INSERT INTO company_log (at, who, mode, intention, did, result, note, updated_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    at,
    e.who.slice(0, 200),
    e.mode,
    intention,
    did,
    result,
    note || null,
    at,
    result === "done" ? at : null
  )[0];
  return entryOf(r);
}

/** Set an entry's result later, and add to its note. What it was for and
 *  what was done stay as added. by: who resolves (their email), and
 *  whether they may resolve anyone's (an admin or the owner); else only
 *  their own. */
export function resolveEntry(
  sql: Sql,
  id: unknown,
  c: { result?: unknown; note?: unknown; did?: unknown; intention?: unknown },
  by: { email: string; anyEntry: boolean },
  now = Date.now()
): LogEntry | { error: string } {
  ensureLog(sql);
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return { error: "id: the entry's number (companyLog list)." };
  if ((c.did !== undefined && c.did !== null && c.did !== "") || (c.intention !== undefined && c.intention !== null && c.intention !== "")) {
    return { error: "What an entry was for and what was done don't change after it is added: put what happened since in note, or add a new entry." };
  }
  if (!isResult(c.result)) return { error: `result: one of ${LOG_RESULTS.join(", ")}.` };
  const note = text("note", c.note, NOTE_MAX);
  if (typeof note !== "string") return note;
  const was = rows(sql, "SELECT * FROM company_log WHERE id = ?", n)[0];
  if (!was) return { error: `No entry ${n} in this company's log.` };
  if (!by.anyEntry && String(was.who).toLowerCase() !== by.email.toLowerCase()) return { error: "Only who wrote this entry, an admin or the owner can resolve it." };
  const notes = note ? (was.note ? `${String(was.note)} · ${note}` : note) : was.note === null || was.note === undefined ? null : String(was.note);
  if (notes && notes.length > NOTES_MAX) return { error: `This entry's notes are full (${NOTES_MAX} characters): add a new entry instead.` };
  const at = iso(now);
  const r = rows(
    sql,
    `UPDATE company_log SET result = ?, note = ?, resolved_by = ?, updated_at = ?,
            done_at = CASE WHEN ? = 'done' THEN COALESCE(CASE WHEN result = 'done' THEN done_at END, ?) ELSE NULL END
      WHERE id = ? RETURNING *`,
    c.result,
    notes,
    by.email.slice(0, 200),
    at,
    c.result,
    at,
    n
  )[0];
  return entryOf(r);
}

/** The latest entries, newest first; before: only older ones (an id) */
export function listEntries(sql: Sql, o: { limit?: number; before?: number } = {}): LogEntry[] {
  ensureLog(sql);
  const limit = Math.min(Math.max(Math.floor(Number(o.limit) || LOG_SHOWN), 1), 100);
  const before = Number(o.before);
  return (Number.isInteger(before) && before > 0
    ? rows(sql, "SELECT * FROM company_log WHERE id < ? ORDER BY id DESC LIMIT ?", before, limit)
    : rows(sql, "SELECT * FROM company_log ORDER BY id DESC LIMIT ?", limit)
  ).map(entryOf);
}

/** The week's two numbers: entries done in it by people, and by the engine */
export function momentumOf(sql: Sql, now = Date.now()): Momentum {
  ensureLog(sql);
  const from = iso(weekStart(now));
  const to = iso(weekStart(now) + 7 * 86400_000);
  const r = rows(
    sql,
    "SELECT SUM(mode = 'engine') AS engine, SUM(mode IN ('founder', 'teammate')) AS team FROM company_log WHERE result = 'done' AND done_at >= ? AND done_at < ?",
    from,
    to
  )[0];
  return { week: isoWeek(now), founderAndTeam: Number(r?.team) || 0, engine: Number(r?.engine) || 0 };
}

/** After a log write, this week's two numbers to the company's row in D1.
 *  One push at a time per company object, each counted right before it is
 *  written, so the last write holds the latest numbers (saveMomentum also
 *  never puts an earlier week over a later one). */
const pushes = new WeakMap<object, Promise<void>>();
export function pushMomentum(db: D1Database, sql: Sql, companyId: string): Promise<void> {
  const next = (pushes.get(sql) ?? Promise.resolve()).then(() => saveMomentum(db, companyId, momentumOf(sql))).catch(() => {});
  pushes.set(sql, next);
  return next;
}

/** Everything, oldest first: the account export (company-do.ts accountExport) */
export function logExport(sql: Sql): LogEntry[] {
  try {
    return rows(sql, "SELECT * FROM company_log ORDER BY id").map(entryOf);
  } catch {
    return [];
  }
}

/** One address in a text, in any case; never part of another address (a full
 *  stop after it ends the sentence, not the address) */
export const wholeAddress = (email: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_.+-])${email.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\.?[\\p{L}\\p{N}_-])`, "giu");

/** Someone deleted their account: the entries they wrote or resolved say
 *  "deleted account", and the notes that name them (chat-note.ts: who joined,
 *  left or was removed) "a former member". Throws when the notes couldn't be
 *  done: the deletion's cron tries again. */
export function forgetLogPerson(sql: Sql, email: string): number {
  const e = email.trim().toLowerCase();
  if (!e) return 0;
  let n = 0;
  // (a card's result too: whose leaving took a scheduled post off, account-cards.ts)
  const clean = (table: "chat_message" | "card", select: string, update: string) => {
    if (!rows(sql, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", table).length) return;
    for (const r of rows(sql, select, e)) {
      const text = String(r.text).replace(wholeAddress(e), "a former member");
      if (text !== r.text) sql.exec(update, text, r.id), n++;
    }
  };
  clean("chat_message", "SELECT id, content AS text FROM chat_message WHERE instr(lower(content), ?) > 0", "UPDATE chat_message SET content = ? WHERE id = ?");
  clean("card", "SELECT id, result AS text FROM card WHERE instr(lower(result), ?) > 0", "UPDATE card SET result = ? WHERE id = ?");
  try {
    ensureLog(sql);
    n +=
      Number(
        sql.exec(
          `UPDATE company_log SET who = CASE WHEN lower(who) = ?1 THEN 'deleted account' ELSE who END,
                  resolved_by = CASE WHEN lower(resolved_by) = ?1 THEN 'deleted account' ELSE resolved_by END
            WHERE lower(who) = ?1 OR lower(resolved_by) = ?1`,
          e
        ).rowsWritten
      ) || 0;
  } catch {}
  return n;
}

/** The company's context documents (context-docs.ts) */
export { contextDocs } from "./context-docs";
