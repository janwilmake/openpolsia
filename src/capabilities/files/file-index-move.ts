// The backfill, the reset and the cron of the file index (file-index.ts):
// only the 15-minute cron and a rollback use them, so they come with the
// Worker's second part (late-part.ts); writes and reads need none of it.

import { FILE_COMPANIES_SQL } from "../../platform/file-total";
import {
  ROW_COLS,
  asRow,
  d1Rows,
  one,
  parts,
  marks,
  type BackfillAnswer,
  type BackfillOptions,
  type FileIndexDoor,
  type FileIndexHost,
  type FileIndexOp,
  type FileRow,
  type LocalFileRows,
  type RecountAnswer,
  prefixEnd,
  lowerBound
} from "./file-index";

export const BACKFILL_PAGE = 500;

/** ... and on the DO's rows (LocalFileRows.run's rest). */
export function coldLocal(rows: LocalFileRows, op: FileIndexOp): unknown {
  const sql = rows.sql;
  switch (op.op) {
    case "range":
      return rows.range(op.from, op.to, op.limit, op.after);
    case "rangeTotal": {
      const r = one(sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ?", op.from, op.to);
      return { files: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
    }
    case "forgetPrefix": {
      const keys = [...sql.exec("SELECT key FROM file_object WHERE key >= ? AND key < ? AND updated_at <= ?", op.prefix, prefixEnd(op.prefix), op.until)].map((r) => String(r.key));
      for (const k of keys) rows.drop(k);
      return null;
    }
    case "fix":
      for (const f of op.fixes) {
        const now = rows.get(f.key);
        if ("add" in f) {
          if (!now) rows.set({ key: f.key, size: f.add, ver: "reconciled", updated_at: op.at });
        } else if (now && now.updated_at === f.was) {
          if (f.size === null) rows.drop(f.key);
          else rows.set({ ...now, size: f.size, updated_at: op.at });
        }
      }
      return null;
    case "recount": {
      const last = one(sql, "SELECT counted_at FROM file_sum WHERE id = 1")?.counted_at;
      if (op.minAgeMs && typeof last === "string" && Date.parse(op.at) - Date.parse(last) < op.minAgeMs) return { skipped: true } satisfies RecountAnswer;
      const kept = rows.sum();
      const r = one(sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object");
      const real = { files: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
      sql.exec("UPDATE file_sum SET files = ?, bytes = ?, counted_at = ? WHERE id = 1", real.files, real.bytes, op.at);
      const off = { files: kept.files - real.files, bytes: kept.bytes - real.bytes };
      return { off: off.files || off.bytes ? off : null } satisfies RecountAnswer;
    }
    default:
      return rows.run(op);
  }
}

/** Rows with lo < key <= hi (hi null: to the end of the company) become
 *  exactly `page` (a backfill page). */
function replaceRange(rows: LocalFileRows, lo: string, hi: string | null, page: FileRow[]) {
  const end = hi ?? rows.companyId + "0";
  const gone = [...rows.sql.exec(`SELECT key FROM file_object WHERE key > ? AND ${hi === null ? "key < ?" : "key <= ?"}`, lo, end)].map((r) => String(r.key));
  const keep = new Set(page.map((r) => r.key));
  for (const k of gone) if (!keep.has(k)) rows.drop(k);
  for (const r of page) rows.set(r);
}
const BACKFILL_PAGES = 10;

/** One page of the backfill: by primary key. `+company_id` keeps SQLite off
 *  the index file_object_company (company_id, size): with it, every page
 *  sorted all of a large company's rows (654 ms a page on a copy with
 *  657,000, against 12 ms walking the key; file-index-test checks the plan).
 *  One lower bound (lowerBound): the cursor once there is one. ?1 the lower
 *  bound, ?2 the end, ?3 the company, ?4 the limit. */
export const backfillPageSql = (start: string, cursor: string) =>
  `SELECT ${ROW_COLS} FROM file_object WHERE key ${lowerBound(start, cursor).op} ?1 AND key < ?2 AND +company_id = ?3 ORDER BY key LIMIT ?4`;

/** Copy the next pages of D1's rows into the DO; when every row is here,
 *  nothing waits in redo and D1's own count agrees, the DO decides from
 *  then on ("do"). In "do" mode: what D1 still lacks goes to it. Safe to
 *  call again at any time (the cron does). */
export async function backfillHost(h: FileIndexHost, o: BackfillOptions = {}): Promise<BackfillAnswer> {
  const pageSize = Math.max(1, Math.min(o.pageSize ?? BACKFILL_PAGE, 1000));
  const pages = Math.max(1, o.pages ?? BACKFILL_PAGES);
  const start = `${h.o.companyId}/`;
  const end = `${h.o.companyId}0`;
  let used = 0;
  for (let i = 0; i < pages && h.state().mode !== "do"; i++) {
    used++;
    const last = await h.turn(async (late) => {
      if (h.state().mode === "do") return true;
      // What D1 changed without the DO hearing of it: first
      const prefix = one(h.o.sql, "SELECT prefix, until FROM file_index_redo_prefix LIMIT 1");
      if (prefix) {
        const p = { op: "forgetPrefix" as const, prefix: String(prefix.prefix), until: String(prefix.until) };
        await h.d1(p);
        if (late()) return false;
        // rows.run knows no forgetPrefix (it threw here, every run)
        coldLocal(h.rows, p);
        h.o.sql.exec("DELETE FROM file_index_redo_prefix WHERE prefix = ? AND until = ?", p.prefix, p.until);
        return false;
      }
      const redo = new Map(([...h.o.sql.exec("SELECT key, seq FROM file_index_redo ORDER BY key LIMIT ?", pageSize)] as { key: string; seq: number }[]).map((r) => [String(r.key), Number(r.seq)]));
      if (redo.size) {
        const got = await d1Rows(h.o.db, [...redo.keys()]);
        if (late()) return false;
        h.rows.mirror([...redo.keys()], got);
        h.clear(redo);
        return false;
      }
      const s = h.state();
      if (s.mode === "d1") h.setState({ mode: "copy", cursor: "", copied: 0 });
      const cursor = h.state().cursor ?? "";
      if (cursor !== end) {
        const r = await h.o.db.prepare(backfillPageSql(start, cursor)).bind(lowerBound(start, cursor).key, end, h.o.companyId, pageSize).all<Record<string, unknown>>();
        // Others went on meanwhile: this page may be older than they are
        if (late()) return false;
        const rows = (r.results || []).map(asRow);
        const full = rows.length === pageSize;
        replaceRange(h.rows, cursor, full ? rows[rows.length - 1].key : null, rows);
        const copied = h.state().copied + rows.length;
        if (full) {
          h.setState({ cursor: rows[rows.length - 1].key, copied });
          return false;
        }
        // Every row is here: the cursor past the last key (a later call
        // copies nothing more), the mode once redo is empty
        h.setState({ cursor: end, copied });
      }
      if (h.redoCount() || h.stuck) return false;
      // Last: D1's own count of the company against the DO's (in this
      // turn: no write between); any difference, the copy starts over
      const d = await h.o.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE company_id = ?").bind(h.o.companyId).first<{ n: number; b: number }>();
      if (late()) return false;
      coldLocal(h.rows, { op: "recount", at: new Date().toISOString() });
      const here = h.rows.sum();
      if (Number(d?.n) !== here.files || Number(d?.b) !== here.bytes) {
        console.error(JSON.stringify({ file_index_count_off: h.o.companyId, d1: { files: Number(d?.n), bytes: Number(d?.b) }, here }));
        h.restart();
        return false;
      }
      // Stopped by hand (the rollback) meanwhile: no switch (asked last)
      if ((await h.stopped()) || late()) return false;
      h.setState({ mode: "do" });
      console.log(JSON.stringify({ file_index_moved: h.o.companyId, files: here.files, bytes: here.bytes }));
      return true;
    });
    if (last) break;
  }
  // "do" mode: what D1 still lacks (also from before an eviction)
  if (h.state().mode === "do" && h.redoCount()) await h.toD1();
  const s = h.state();
  return { mode: s.mode, copied: s.copied, redo: h.redoCount(), pages: used, ...h.rows.sum() };
}

/** Back to "D1 decides", nothing copied (the rollback): in "do" mode
 *  first everything D1 lacks goes to it; if that fails, the mode stays
 *  (ok false, tried again). */
export function resetHost(h: FileIndexHost): Promise<{ ok: boolean; redo: number }> {
  return h.turn(async () => {
    if (h.state().mode === "do") {
      await h.toD1();
      if (h.redoCount()) return { ok: false, redo: h.redoCount() };
      // ("d1" mode: redo means what the DO lacks; nothing does now)
    }
    h.restart();
    console.log(JSON.stringify({ file_index_reset: h.o.companyId }));
    return { ok: true, redo: h.redoCount() };
  });
}

/** "do" mode: D1 gets what waits in redo, in the order of the DO's
 *  changes (FileIndexHost.toD1 runs one at a time). Never throws: a copy
 *  that fails leaves the redo for the next one, counts in d1_behind, and
 *  marks the company behind for the cron. */
export async function flushD1(h: FileIndexHost): Promise<void> {
  const db = h.o.db;
  try {
    for (const p of [...h.o.sql.exec("SELECT prefix, until FROM file_index_redo_prefix")] as { prefix: string; until: string }[]) {
      await h.d1({ op: "forgetPrefix", prefix: String(p.prefix), until: String(p.until) });
      h.o.sql.exec("DELETE FROM file_index_redo_prefix WHERE prefix = ? AND until = ?", p.prefix, p.until);
    }
    for (;;) {
      const waiting = new Map(([...h.o.sql.exec("SELECT key, seq FROM file_index_redo ORDER BY key LIMIT 500")] as { key: string; seq: number }[]).map((r) => [String(r.key), Number(r.seq)]));
      if (!waiting.size) break;
      const all = [...waiting.keys()];
      const rows = all.map((k) => h.rows.get(k));
      const set = rows.filter((r): r is FileRow => !!r);
      const gone = all.filter((k, i) => !rows[i]);
      const stmts: D1PreparedStatement[] = [];
      for (const p of parts(set, 20)) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ${p.map(() => "(?, ?, ?, ?, ?)").join(", ")}
                 ON CONFLICT(key) DO UPDATE SET company_id = excluded.company_id, size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`
            )
            .bind(...p.flatMap((r) => [r.key, h.o.companyId, r.size, r.ver, r.updated_at]))
        );
      }
      for (const p of parts(gone)) stmts.push(db.prepare(`DELETE FROM file_object WHERE key IN (${marks(p.length)})`).bind(...p));
      await db.batch(stmts);
      h.clear(waiting);
      if (waiting.size < 500) break;
    }
    const behind = h.state().d1Behind;
    if (behind) {
      h.o.sql.exec("UPDATE file_index_state SET d1_behind = 0 WHERE id = 1");
      console.log(JSON.stringify({ file_index_d1_caught_up: h.o.companyId, failed_copies: behind }));
    }
  } catch (e) {
    let behind = 0;
    try {
      h.o.sql.exec("UPDATE file_index_state SET d1_behind = d1_behind + 1 WHERE id = 1");
      behind = h.state().d1Behind;
    } catch {}
    console.error(JSON.stringify({ file_index_d1_behind: h.o.companyId, failed_copies: behind, waiting: h.redoCount(), error: String(e).slice(0, 200) }));
    // The cron flushes it (moveFileIndexes picks "behind" again)
    await db
      .prepare("UPDATE file_index SET state = 'behind', updated_at = ? WHERE company_id = ? AND state = 'done'")
      .bind(new Date().toISOString(), h.o.companyId)
      .run()
      .catch(() => {});
  }
}

// ---------- The cron: every company's backfill (worker.ts) ----------

/** Per cron run (every 15 minutes): at most this many pages of
 *  BACKFILL_PAGE rows in all, read from D1 by primary key (light), at most
 *  MOVE_PAGES_PER_COMPANY of them for one company, at most this many
 *  companies. 650,000 rows: about 33 runs, a little over 8 hours. */
export const MOVE_PAGES_PER_RUN = 200;
export const MOVE_PAGES_PER_COMPANY = 40;
export const MOVE_COMPANIES_PER_RUN = 50;
/** Companies put back to "D1 decides" per run in a rollback (each: D1 gets
 *  what it lacks, then the mode): 800 an hour */
export const RESETS_PER_RUN = 200;

/** The row of file_index that stops every move (the rollback): state held */
export const STOP_ROW = "*";

/** The table isn't there yet (migration 0148 still to run): nothing moves. */
const noIndexTable = (e: unknown) => /no such table: (main\.)?file_index\b/i.test(String(e));

/** Move the next companies' rows into their DOs. The central row
 *  (file_index, migration 0148) says where each is:
 *    copying  being copied (its DO: D1 decides)
 *    done     its DO decides; D1 gets each change after it
 *    behind   done, but D1's copy failed: the next run flushes it
 *    gone     a deleted company (its DO is wiped; cleanup deletes the rows)
 *    failed   tried again next run (also a company whose DO never was one)
 *    reset    asked for by hand: the next run puts its DO back to "D1
 *             decides", after D1 got everything, then
 *    held     not copied again until set to copying by hand
 *  The row '*' with state held stops all of it (the rollback, PR #626):
 *  no copying, and every company not held or gone is reset, a few hundred
 *  a run. Every company the cron ever called has its row (written before
 *  the call). Before migration 0148: nothing. */
export async function moveFileIndexes(
  env: { DB: D1Database; COMPANY_DO: DurableObjectNamespace },
  o: { companies?: number; pages?: number; perCompany?: number; pageSize?: number; resets?: number } = {}
): Promise<{ company: string; mode: BackfillAnswer["mode"] | "failed" | "held" | "reset"; copied: number }[]> {
  const out: { company: string; mode: BackfillAnswer["mode"] | "failed" | "held" | "reset"; copied: number }[] = [];
  const stub = (companyId: string) => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as FileIndexDoor;
  const now = () => new Date().toISOString();
  /** A company's row after a call; never over a reset or held set meanwhile */
  const write = (companyId: string, state: string, a: BackfillAnswer | null) =>
    env.DB.prepare(
      `INSERT INTO file_index (company_id, state, copied, files, bytes, updated_at) VALUES (?1, ?2, COALESCE(?3, 0), ?4, ?5, ?6)
       ON CONFLICT(company_id) DO UPDATE SET state = excluded.state, copied = COALESCE(?3, copied), files = COALESCE(?4, files), bytes = COALESCE(?5, bytes), updated_at = excluded.updated_at
       WHERE file_index.state NOT IN ('reset', 'held') OR ?2 = 'held'`
    )
      .bind(companyId, state, a?.copied ?? null, a?.files ?? null, a?.bytes ?? null, now())
      .run()
      .catch((e) => console.error("file index row not written", String(e).slice(0, 200)));
  const limit = o.companies ?? MOVE_COMPANIES_PER_RUN;
  let stopped: boolean;
  try {
    stopped = (await env.DB.prepare("SELECT state FROM file_index WHERE company_id = ?").bind(STOP_ROW).first<{ state: string }>())?.state === "held";
  } catch (e) {
    if (noIndexTable(e)) return [];
    throw e;
  }
  // The rollback first: these DOs back to "D1 decides". Stopped: every
  // company not held or gone; else the ones reset by hand
  const resets = (
    await env.DB.prepare(`SELECT company_id FROM file_index WHERE company_id != ?1 AND ${stopped ? "state NOT IN ('held', 'gone')" : "state = 'reset'"} ORDER BY updated_at LIMIT ?2`)
      .bind(STOP_ROW, o.resets ?? RESETS_PER_RUN)
      .all<{ company_id: string }>()
  ).results.map((r) => String(r.company_id));
  for (const companyId of resets) {
    let held = false;
    try {
      const r = await stub(companyId).fileIndexReset(companyId);
      held = r.ok;
      if (!r.ok) console.error(JSON.stringify({ file_index_reset_waits: companyId, redo: r.redo }));
    } catch (e) {
      console.error("file index reset failed", companyId, String(e).slice(0, 200));
    }
    out.push({ company: companyId, mode: held ? "held" : "reset", copied: 0 });
    if (held) await write(companyId, "held", null);
    else
      await env.DB.prepare("UPDATE file_index SET state = 'reset', updated_at = ? WHERE company_id = ? AND state != 'held'")
        .bind(now(), companyId)
        .run()
        .catch(() => {});
  }
  if (stopped) return out;
  const todo = (
    await env.DB.prepare(
      `SELECT c.company_id FROM (${FILE_COMPANIES_SQL}) c LEFT JOIN file_index i ON i.company_id = c.company_id
       WHERE i.state IS NULL OR i.state NOT IN ('done', 'gone', 'held', 'reset') ORDER BY i.updated_at IS NOT NULL, i.updated_at LIMIT ?`
    )
      .bind(limit)
      .all<{ company_id: string }>()
  ).results.map((r) => String(r.company_id));
  let left = o.pages ?? MOVE_PAGES_PER_RUN;
  for (const companyId of todo) {
    if (left <= 0) break;
    // Its row before the call: a rollback finds every company the cron
    // touched (and one stopped meanwhile isn't called)
    const go = await env.DB.prepare(
      `INSERT INTO file_index (company_id, state, copied, updated_at) VALUES (?1, 'copying', 0, ?2) ON CONFLICT(company_id) DO UPDATE SET updated_at = excluded.updated_at
       WHERE file_index.state NOT IN ('reset', 'held') AND NOT EXISTS (SELECT 1 FROM file_index WHERE company_id = ?3 AND state = 'held') RETURNING state`
    )
      .bind(companyId, now(), STOP_ROW)
      .first<{ state: string }>()
      .catch((e) => (console.error("file index row not written", String(e).slice(0, 200)), null));
    if (!go) continue;
    let state: string;
    let a: BackfillAnswer | null = null;
    try {
      a = await stub(companyId).fileIndexBackfill(companyId, { pages: Math.min(o.perCompany ?? MOVE_PAGES_PER_COMPANY, left), pageSize: o.pageSize });
      left -= Math.max(1, a.pages);
      state = a.mode === "do" ? (a.redo ? "behind" : "done") : a.mode === "gone" ? "gone" : "copying";
      // Gone, but the company is there (or in its trash): its DO never
      // knew it. Not final: its rows must not be lost when D1's table goes
      if (state === "gone") {
        const here = await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?1 UNION ALL SELECT 1 FROM company_trash WHERE company_id = ?1`)
          .bind(companyId)
          .first()
          .catch(() => ({ x: 1 }));
        if (here) {
          state = "failed";
          console.error(JSON.stringify({ file_index_no_object: companyId, note: "the company exists, its object doesn't know it: its rows stay in D1" }));
        }
      }
      out.push({ company: companyId, mode: state === "failed" ? "failed" : a.mode, copied: a.copied });
    } catch (e) {
      left--;
      console.error("file index move failed", companyId, String(e).slice(0, 200));
      state = "failed";
      out.push({ company: companyId, mode: "failed", copied: 0 });
    }
    await write(companyId, state, a);
  }
  return out;
}
