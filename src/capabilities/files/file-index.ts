// The index of a company's files in R2: one row per stored file (key, size,
// ver, updated_at), what the quota, the bash tree, a move and the billing
// read. It moves from the shared D1 (table file_object, migration 0022) into
// each company's own Durable Object (the same table in the DO's SQLite), so
// the central database stops growing with files (Jan, 14 Dec 2026).
//
// Every read and write of a company's rows goes through its company DO
// (CompanyDO.fileIndex, FileIndexHost below), which is in one of two modes:
//
//   "d1"   D1 decides (as before): each write runs on D1 first, then the
//          rows it touched are read back from D1 and set in the DO the same
//          (dual write). Reads come from D1. A backfill (fileIndexBackfill,
//          the cron: moveFileIndexes) copies the company's D1 rows into the
//          DO page by page, by key, in the same queue as the writes, so no
//          write falls between a page's read and its copy.
//   "do"   the backfill went through every row: the DO decides (the quota
//          check is one synchronous step in the DO), reads come from the DO,
//          and D1 gets each change after it, in order, in the background
//          (kept until the follow-up drops D1's table; its file_total
//          triggers keep counting meanwhile).
//
// A key D1 might have changed without the DO hearing of it (a write whose
// read-back failed) waits in file_index_redo; the backfill sets those first
// and only switches to "do" when none is left. In "do" mode the same table
// holds the keys whose copy to D1 failed: the next copy carries them.
//
// Without a COMPANY_DO binding (some tests) fileIndex() runs on D1 alone,
// exactly as before. A deleted company's DO is never woken for it.

import { FILE_COMPANIES_SQL, companyFileBytes, noFileTotal, countCompany, recountCompany } from "../../platform/file-total";

export interface FileRow {
  key: string;
  size: number;
  ver: string;
  updated_at: string;
}
export interface Reservation {
  key: string;
  ver: string;
  old: { size: number; ver: string } | null;
}
/** One fix of the reconcile (files.ts reconcileFileUsage): a row that
 *  wasn't changed since it was read (was: its updated_at) gets size, or
 *  goes (size null); or a row R2 holds and the index doesn't (add) */
export type FileFix = { key: string; was: string; size: number | null } | { key: string; add: number };

export type FileIndexOp =
  | { op: "reserve"; key: string; size: number; quota: number | null; ver: string; at: string }
  | { op: "rollback"; key: string; ver: string; old: { size: number; ver: string } | null; at: string }
  | { op: "forget"; keys: string[] }
  | { op: "rows"; keys: string[] }
  | { op: "put"; rows: { key: string; size: number; ver: string }[]; at: string }
  | { op: "rename"; from: string; to: string; at: string }
  | { op: "range"; from: string; to: string; after?: string; limit: number }
  | { op: "rangeTotal"; from: string; to: string }
  | { op: "total" }
  | { op: "forgetPrefix"; prefix: string; until: string }
  | { op: "fix"; fixes: FileFix[]; at: string }
  | { op: "recount"; at: string };

/** What answers an op: D1, the DO, or the DO's RPC door */
export type FileIndexRun = (op: FileIndexOp) => Promise<unknown>;

/** D1 takes at most 100 bound values per statement */
const IN_PART = 90;
const parts = <T>(a: T[], n = IN_PART): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
};
const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

/** The typed face of an index (one company's rows). */
export class FileIndex {
  constructor(private run: FileIndexRun) {}

  /** Count `size` bytes for this key (replacing what it counted), if the
   *  company stays within `quota` (null: no limit); a smaller replacement
   *  always fits. Null: over the quota. Throws when the index fails. */
  async reserve(key: string, size: number, quota: number | null, ver: string): Promise<Reservation | null> {
    return (await this.run({ op: "reserve", key, size, quota, ver, at: new Date().toISOString() })) as Reservation | null;
  }
  /** A put failed: what the key counted comes back, unless another write
   *  changed it meanwhile. */
  async rollback(r: Reservation): Promise<void> {
    await this.run({ op: "rollback", key: r.key, ver: r.ver, old: r.old, at: new Date().toISOString() });
  }
  /** These keys are gone: their rows too. The bytes they counted. */
  async forget(keys: string[]): Promise<number> {
    if (!keys.length) return 0;
    return Number(await this.run({ op: "forget", keys })) || 0;
  }
  /** The rows of these keys (the ones there are). */
  async rows(keys: string[]): Promise<FileRow[]> {
    if (!keys.length) return [];
    return (await this.run({ op: "rows", keys: [...new Set(keys)] })) as FileRow[];
  }
  /** Rows written (a replaced key gets the new size and version). */
  async put(rows: { key: string; size: number; ver: string }[]): Promise<void> {
    if (!rows.length) return;
    await this.run({ op: "put", rows, at: new Date().toISOString() });
  }
  /** A file moved to another key (its row with it; what `to` counted goes,
   *  but only when `from` has a row). */
  async rename(from: string, to: string): Promise<void> {
    await this.run({ op: "rename", from, to, at: new Date().toISOString() });
  }
  /** Rows with from <= key < to (and key > after), by key. */
  async range(from: string, to: string, limit: number, after?: string): Promise<FileRow[]> {
    return (await this.run({ op: "range", from, to, limit, ...(after ? { after } : {}) })) as FileRow[];
  }
  /** Files and bytes with from <= key < to. */
  async rangeTotal(from: string, to: string): Promise<{ files: number; bytes: number }> {
    return (await this.run({ op: "rangeTotal", from, to })) as { files: number; bytes: number };
  }
  /** The company's bytes. Throws when the index fails. */
  async total(): Promise<number> {
    return Number(await this.run({ op: "total" })) || 0;
  }
  /** Rows under a prefix not written after `until` (a cleanup). */
  async forgetPrefix(prefix: string, until: string): Promise<void> {
    await this.run({ op: "forgetPrefix", prefix, until });
  }
  async fix(fixes: FileFix[]): Promise<void> {
    if (!fixes.length) return;
    await this.run({ op: "fix", fixes, at: new Date().toISOString() });
  }
  /** Count again; how far off the kept total was, or null. */
  async recount(): Promise<{ files: number; bytes: number } | null> {
    return (await this.run({ op: "recount", at: new Date().toISOString() })) as { files: number; bytes: number } | null;
  }
}

/** The company DO's door for this (CompanyDO.fileIndex). */
export interface FileIndexDoor {
  fileIndex(companyId: string, op: FileIndexOp): Promise<unknown>;
  fileIndexBackfill(companyId: string, o?: BackfillOptions): Promise<BackfillAnswer>;
}
export interface FileIndexEnv {
  DB: D1Database;
  COMPANY_DO?: DurableObjectNamespace;
}

/** A company's index: through its company DO, or D1 alone without one. */
export function fileIndex(env: FileIndexEnv, companyId: string): FileIndex {
  if (env.COMPANY_DO) {
    const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as Partial<FileIndexDoor>;
    // (a test's fake company object may not have the door)
    if (typeof stub?.fileIndex === "function") return new FileIndex((op) => stub.fileIndex!(companyId, op));
  }
  return new FileIndex(d1Run(env.DB, companyId));
}

/** D1 alone: a company that is deleted (its DO is wiped) and the tests. */
export const d1FileIndex = (db: D1Database, companyId: string) => new FileIndex(d1Run(db, companyId));

// ---------- D1 (migration 0022; file_total: 0120) ----------

const ROW_COLS = "key, size, ver, updated_at";
const asRow = (r: Record<string, unknown>): FileRow => ({ key: String(r.key), size: Number(r.size) || 0, ver: String(r.ver), updated_at: String(r.updated_at) });

async function d1Rows(db: D1Database, keys: string[]): Promise<FileRow[]> {
  if (!keys.length) return [];
  const out: FileRow[] = [];
  const res = await db.batch<Record<string, unknown>>(parts([...new Set(keys)]).map((p) => db.prepare(`SELECT ${ROW_COLS} FROM file_object WHERE key IN (${marks(p.length)})`).bind(...p)));
  for (const r of res) for (const row of r.results || []) out.push(asRow(row));
  return out;
}

const was = (o?: { size: number | null; ver: string | null } | null) => (o && o.ver !== null && o.ver !== undefined ? { size: Number(o.size), ver: String(o.ver) } : null);

/** One round trip to D1 when there is no limit, and no sum either way
 *  (file_total): a put costs the same with 10 or 650,000 files. */
async function d1Reserve(db: D1Database, companyId: string, o: Extract<FileIndexOp, { op: "reserve" }>): Promise<Reservation | null> {
  const { key, size, quota, ver, at } = o;
  if (quota === null) {
    const [old] = await db.batch<{ size: number; ver: string }>([
      db.prepare("SELECT size, ver FROM file_object WHERE key = ?").bind(key),
      db
        .prepare(
          `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`
        )
        .bind(key, companyId, size, ver, at)
    ]);
    return { key, ver, old: was(old.results?.[0]) };
  }
  // The company's other files: its total less what this key counts now. A
  // company not counted yet is counted first; without a total the sum is
  // NULL and nothing fits
  let others = "(SELECT bytes FROM file_total WHERE company_id = ?2) - COALESCE((SELECT size FROM file_object WHERE key = ?1 AND company_id = ?2), 0)";
  let old: { size: number | null; ver: string | null; counted?: number } | null;
  try {
    old = await db
      .prepare(`SELECT o.size, o.ver, EXISTS (SELECT 1 FROM file_total WHERE company_id = ?2) AS counted FROM (SELECT 1) LEFT JOIN file_object o ON o.key = ?1`)
      .bind(key, companyId)
      .first();
    if (!old?.counted) await countCompany(db, companyId);
  } catch (e) {
    if (!noFileTotal(e)) throw e;
    // Before migration 0120
    others = "(SELECT COALESCE(SUM(size), 0) FROM file_object WHERE company_id = ?2 AND key != ?1)";
    old = await db.prepare("SELECT size, ver FROM file_object WHERE key = ?").bind(key).first();
  }
  const row = await db
    .prepare(
      `INSERT INTO file_object (key, company_id, size, ver, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE ?3 <= ?6 - (${others})
          OR ?3 <= COALESCE((SELECT size FROM file_object WHERE key = ?1), -1)
       ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at
       RETURNING ver`
    )
    .bind(key, companyId, size, ver, at, quota)
    .first<{ ver: string }>();
  return row ? { key, ver, old: was(old) } : null;
}

/** The ops on D1, as files.ts ran them before the move. */
export function d1Run(db: D1Database, companyId: string): FileIndexRun {
  return async (op) => {
    switch (op.op) {
      case "reserve":
        return d1Reserve(db, companyId, op);
      case "rollback":
        if (op.old) await db.prepare("UPDATE file_object SET size = ?, ver = ?, updated_at = ? WHERE key = ? AND ver = ?").bind(op.old.size, op.old.ver, op.at, op.key, op.ver).run();
        else await db.prepare("DELETE FROM file_object WHERE key = ? AND ver = ?").bind(op.key, op.ver).run();
        return null;
      case "forget": {
        let bytes = 0;
        for (const p of parts(op.keys)) {
          const r = await db.prepare(`DELETE FROM file_object WHERE key IN (${marks(p.length)}) RETURNING size`).bind(...p).all<{ size: number }>();
          for (const row of r.results || []) bytes += Number(row.size) || 0;
        }
        return bytes;
      }
      case "rows":
        return d1Rows(db, op.keys);
      case "put": {
        const stmts = parts(op.rows, 20).map((p) =>
          db
            .prepare(
              `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ${p.map(() => "(?, ?, ?, ?, ?)").join(", ")}
               ON CONFLICT(key) DO UPDATE SET company_id = excluded.company_id, size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`
            )
            .bind(...p.flatMap((r) => [r.key, companyId, r.size, r.ver, op.at]))
        );
        if (stmts.length) await db.batch(stmts);
        return null;
      }
      case "rename":
        // Not UPDATE OR REPLACE: the row it replaces would leave without its
        // trigger (file_total, 0120). What `to` counted goes only when there
        // is a row to take its place
        await db.batch([
          db.prepare("DELETE FROM file_object WHERE key = ?1 AND ?1 != ?2 AND EXISTS (SELECT 1 FROM file_object WHERE key = ?2)").bind(op.to, op.from),
          db.prepare("UPDATE file_object SET key = ?, updated_at = ? WHERE key = ?").bind(op.to, op.at, op.from)
        ]);
        return null;
      case "range": {
        const r = await db
          .prepare(`SELECT ${ROW_COLS} FROM file_object WHERE key >= ? AND key < ? AND key > ? ORDER BY key LIMIT ?`)
          .bind(op.from, op.to, op.after ?? "", op.limit)
          .all<Record<string, unknown>>();
        return (r.results || []).map(asRow);
      }
      case "rangeTotal": {
        const row = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ?").bind(op.from, op.to).first<{ n: number; b: number }>();
        return { files: Number(row?.n) || 0, bytes: Number(row?.b) || 0 };
      }
      case "total":
        return companyFileBytes(db, companyId);
      case "forgetPrefix":
        await db.prepare("DELETE FROM file_object WHERE company_id = ? AND substr(key, 1, ?) = ? AND updated_at <= ?").bind(companyId, op.prefix.length, op.prefix, op.until).run();
        return null;
      case "fix":
        for (const f of op.fixes) {
          if ("add" in f) await db.prepare("INSERT OR IGNORE INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, 'reconciled', ?)").bind(f.key, companyId, f.add, op.at).run();
          else if (f.size === null) await db.prepare("DELETE FROM file_object WHERE key = ? AND updated_at = ?").bind(f.key, f.was).run();
          else await db.prepare("UPDATE file_object SET size = ?, updated_at = ? WHERE key = ? AND updated_at = ?").bind(f.size, op.at, f.key, f.was).run();
        }
        return null;
      case "recount":
        return recountCompany(db, companyId, Date.parse(op.at));
    }
  };
}

/** The keys an op may change (null: none, or a whole prefix). */
function touched(op: FileIndexOp): string[] | null {
  switch (op.op) {
    case "reserve":
    case "rollback":
      return [op.key];
    case "forget":
      return op.keys;
    case "put":
      return op.rows.map((r) => r.key);
    case "rename":
      return [op.from, op.to];
    case "fix":
      return op.fixes.map((f) => f.key);
    default:
      return null;
  }
}

// ---------- The company DO's own table ----------

/** The part of the DO's SqlStorage used here (also Node's SQLite in tests). */
export type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };

export const FILE_INDEX_SQL = `
  CREATE TABLE IF NOT EXISTS file_object (
    key TEXT PRIMARY KEY,
    company_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    ver TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS file_sum (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    files INTEGER NOT NULL,
    bytes INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO file_sum (id, files, bytes) VALUES (1, 0, 0);
  CREATE TABLE IF NOT EXISTS file_index_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    mode TEXT NOT NULL,
    cursor TEXT,
    copied INTEGER NOT NULL DEFAULT 0,
    d1_behind INTEGER NOT NULL DEFAULT 0,
    changed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS file_index_redo (key TEXT PRIMARY KEY);
`;

const one = (sql: Sql, q: string, ...a: unknown[]) => ([...sql.exec(q, ...a)][0] as Record<string, unknown> | undefined) ?? null;

/** The DO's rows, kept with their sum (file_sum) in step: every change of
 *  file_object here goes through set() and drop(). */
export class LocalFileRows {
  constructor(
    private sql: Sql,
    private companyId: string
  ) {
    sql.exec(FILE_INDEX_SQL);
  }
  private bump(files: number, bytes: number) {
    if (files || bytes) this.sql.exec("UPDATE file_sum SET files = files + ?, bytes = bytes + ? WHERE id = 1", files, bytes);
  }
  get(key: string): FileRow | null {
    const r = one(this.sql, `SELECT ${ROW_COLS} FROM file_object WHERE key = ?`, key);
    return r ? asRow(r) : null;
  }
  set(row: FileRow) {
    const old = this.get(row.key);
    this.sql.exec(
      `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`,
      row.key,
      this.companyId,
      row.size,
      row.ver,
      row.updated_at
    );
    this.bump(old ? 0 : 1, row.size - (old?.size ?? 0));
  }
  drop(key: string): number {
    const old = this.get(key);
    if (!old) return 0;
    this.sql.exec("DELETE FROM file_object WHERE key = ?", key);
    this.bump(-1, -old.size);
    return old.size;
  }
  sum(): { files: number; bytes: number } {
    const r = one(this.sql, "SELECT files, bytes FROM file_sum WHERE id = 1");
    return { files: Number(r?.files) || 0, bytes: Number(r?.bytes) || 0 };
  }
  range(from: string, to: string, limit: number, after = ""): FileRow[] {
    return [...this.sql.exec(`SELECT ${ROW_COLS} FROM file_object WHERE key >= ? AND key < ? AND key > ? ORDER BY key LIMIT ?`, from, to, after, limit)].map(asRow);
  }
  /** Set these keys as D1 has them (rows: the ones D1 has). */
  mirror(keys: string[], rows: FileRow[]) {
    const there = new Map(rows.map((r) => [r.key, r]));
    for (const k of new Set(keys)) {
      const r = there.get(k);
      if (r) this.set(r);
      else this.drop(k);
    }
  }
  /** Rows with lo < key <= hi (hi null: to the end of the company) become
   *  exactly `rows` (a backfill page). */
  replaceRange(lo: string, hi: string | null, rows: FileRow[]) {
    const end = hi ?? this.companyId + "0";
    const gone = [...this.sql.exec(`SELECT key FROM file_object WHERE key > ? AND ${hi === null ? "key < ?" : "key <= ?"}`, lo, end)].map((r) => String(r.key));
    const keep = new Set(rows.map((r) => r.key));
    for (const k of gone) if (!keep.has(k)) this.drop(k);
    for (const r of rows) this.set(r);
  }

  /** An op on the DO's rows, the DO deciding. */
  run(op: FileIndexOp): unknown {
    switch (op.op) {
      case "reserve": {
        const old = this.get(op.key);
        if (op.quota !== null) {
          const others = this.sum().bytes - (old?.size ?? 0);
          if (!(op.size <= op.quota - others || op.size <= (old ? old.size : -1))) return null;
        }
        this.set({ key: op.key, size: op.size, ver: op.ver, updated_at: op.at });
        return { key: op.key, ver: op.ver, old: old ? { size: old.size, ver: old.ver } : null } satisfies Reservation;
      }
      case "rollback": {
        const now = this.get(op.key);
        if (!now || now.ver !== op.ver) return null;
        if (op.old) this.set({ key: op.key, size: op.old.size, ver: op.old.ver, updated_at: op.at });
        else this.drop(op.key);
        return null;
      }
      case "forget": {
        let bytes = 0;
        for (const k of op.keys) bytes += this.drop(k);
        return bytes;
      }
      case "rows":
        return op.keys.map((k) => this.get(k)).filter((r): r is FileRow => !!r);
      case "put":
        for (const r of op.rows) this.set({ ...r, updated_at: op.at });
        return null;
      case "rename": {
        const from = this.get(op.from);
        if (!from || op.from === op.to) return null;
        this.drop(op.to);
        this.drop(op.from);
        this.set({ ...from, key: op.to, updated_at: op.at });
        return null;
      }
      case "range":
        return this.range(op.from, op.to, op.limit, op.after);
      case "rangeTotal": {
        const r = one(this.sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ?", op.from, op.to);
        return { files: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
      }
      case "total":
        return this.sum().bytes;
      case "forgetPrefix": {
        const keys = [...this.sql.exec("SELECT key FROM file_object WHERE substr(key, 1, ?) = ? AND updated_at <= ?", op.prefix.length, op.prefix, op.until)].map((r) => String(r.key));
        for (const k of keys) this.drop(k);
        return null;
      }
      case "fix":
        for (const f of op.fixes) {
          const now = this.get(f.key);
          if ("add" in f) {
            if (!now) this.set({ key: f.key, size: f.add, ver: "reconciled", updated_at: op.at });
          } else if (now && now.updated_at === f.was) {
            if (f.size === null) this.drop(f.key);
            else this.set({ ...now, size: f.size, updated_at: op.at });
          }
        }
        return null;
      case "recount": {
        const kept = this.sum();
        const r = one(this.sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object");
        const real = { files: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
        this.sql.exec("UPDATE file_sum SET files = ?, bytes = ? WHERE id = 1", real.files, real.bytes);
        const off = { files: kept.files - real.files, bytes: kept.bytes - real.bytes };
        return off.files || off.bytes ? off : null;
      }
    }
  }
}

// ---------- The host in the company DO ----------

export type FileIndexMode = "d1" | "copy" | "do";
export interface BackfillOptions {
  /** Pages this call copies (each its own turn in the queue) */
  pages?: number;
  /** Rows per page, read from D1 by key */
  pageSize?: number;
}
export interface BackfillAnswer {
  /** gone: a deleted company (its DO is wiped; cleanup deletes the rows) */
  mode: FileIndexMode | "gone";
  copied: number;
  /** Keys still to set from D1 */
  redo: number;
  /** Turns this call took (pages and redo batches) */
  pages: number;
  files: number;
  bytes: number;
}
export const BACKFILL_PAGE = 500;
const BACKFILL_PAGES = 10;
/** A turn in the queue that doesn't end lets the next one go after this
 *  (a request that went away never goes on) */
const TURN_MS = 30_000;

export interface FileIndexHostOptions {
  sql: Sql;
  db: D1Database;
  companyId: string;
  /** ctx.waitUntil: D1's copy of a change in "do" mode */
  background: (p: Promise<unknown>) => void;
  /** TURN_MS (the tests) */
  turnMs?: number;
}

/** One company's index in its DO: the mode, the queue of writes, the
 *  backfill. */
export class FileIndexHost {
  readonly rows: LocalFileRows;
  private d1: FileIndexRun;
  private queue: Promise<unknown> = Promise.resolve();
  private d1Queue: Promise<unknown> = Promise.resolve();
  constructor(private o: FileIndexHostOptions) {
    this.rows = new LocalFileRows(o.sql, o.companyId);
    this.d1 = d1Run(o.db, o.companyId);
    o.sql.exec("INSERT OR IGNORE INTO file_index_state (id, mode, cursor, copied, changed_at) VALUES (1, 'd1', NULL, 0, ?)", new Date().toISOString());
  }

  get companyId() {
    return this.o.companyId;
  }
  state(): { mode: FileIndexMode; cursor: string | null; copied: number; d1Behind: number } {
    const r = one(this.o.sql, "SELECT mode, cursor, copied, d1_behind FROM file_index_state WHERE id = 1");
    return { mode: (r?.mode as FileIndexMode) || "d1", cursor: (r?.cursor as string | null) ?? null, copied: Number(r?.copied) || 0, d1Behind: Number(r?.d1_behind) || 0 };
  }
  private setState(s: { mode?: FileIndexMode; cursor?: string | null; copied?: number }) {
    const now = this.state();
    this.o.sql.exec(
      "UPDATE file_index_state SET mode = ?, cursor = ?, copied = ?, changed_at = ? WHERE id = 1",
      s.mode ?? now.mode,
      s.cursor === undefined ? now.cursor : s.cursor,
      s.copied ?? now.copied,
      new Date().toISOString()
    );
  }
  private redoCount(): number {
    return Number(one(this.o.sql, "SELECT COUNT(*) AS n FROM file_index_redo")?.n) || 0;
  }

  /** Turns that outlived TURN_MS and haven't ended: no switch to "do"
   *  while one may still change D1 */
  private stuck = 0;

  /** One turn after the other. A turn that hangs: the next goes after
   *  TURN_MS, and when the late one ends after all, the copy starts over
   *  (what it did to D1 may have come after a page that copied its keys). */
  private turn<T>(fn: (late: () => boolean) => Promise<T>): Promise<T> {
    let late = false;
    const run = this.queue.then(() => fn(() => late));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = new Promise<void>(
      (resolve) =>
        (timer = setTimeout(() => {
          late = true;
          this.stuck++;
          resolve();
        }, this.o.turnMs ?? TURN_MS))
    );
    run
      .catch(() => {})
      .then(() => {
        clearTimeout(timer);
        if (!late) return;
        this.stuck--;
        if (this.state().mode !== "do") this.setState({ mode: "d1", cursor: null, copied: 0 });
        console.error(JSON.stringify({ file_index_turn_late: this.o.companyId }));
      });
    this.queue = Promise.race([run.catch(() => {}), next]);
    return run;
  }

  async run(op: FileIndexOp): Promise<unknown> {
    const keys = touched(op);
    const writes = keys !== null || op.op === "forgetPrefix";
    if (!writes) {
      // Reads: from whoever decides now
      return this.state().mode === "do" ? this.rows.run(op) : this.d1(op);
    }
    return this.turn(async (late) => {
      if (this.state().mode === "do") {
        const out = this.rows.run(op);
        this.toD1(op, keys);
        return out;
      }
      // D1 decides: it first, then the DO set from what D1 has now
      let out: unknown;
      try {
        out = await this.d1(op);
      } catch (e) {
        // (D1 may have done it anyway)
        if (keys) this.redo(keys);
        throw e;
      }
      if (late()) {
        // Others went on meanwhile: D1's rows are set by the backfill
        if (keys) this.redo(keys);
      } else if (op.op === "forgetPrefix") this.rows.run(op);
      else if (keys) {
        try {
          this.rows.mirror(keys, await d1Rows(this.o.db, keys));
        } catch (e) {
          console.error("file index: read-back failed, the backfill sets it", String(e).slice(0, 200));
          this.redo(keys);
        }
      }
      return out;
    });
  }

  private redo(keys: string[]) {
    for (const k of keys) this.o.sql.exec("INSERT OR IGNORE INTO file_index_redo (key) VALUES (?)", k);
  }

  /** "do" mode: D1 gets the change after the DO, in order, in the
   *  background: the rows of the keys as the DO has them when D1's turn
   *  comes (a later change comes later), with the keys of a copy that
   *  failed before (they wait in file_index_redo: in this mode, what D1
   *  still needs). */
  private toD1(op: FileIndexOp, keys: string[] | null) {
    const db = this.o.db;
    const run = this.d1Queue.then(async () => {
      if (op.op === "forgetPrefix") return void (await this.d1(op));
      const behind = [...this.o.sql.exec("SELECT key FROM file_index_redo ORDER BY key LIMIT 500")].map((r) => String(r.key));
      const all = [...new Set([...keys!, ...behind])];
      try {
        const rows = all.map((k) => this.rows.get(k));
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
              .bind(...p.flatMap((r) => [r.key, this.o.companyId, r.size, r.ver, r.updated_at]))
          );
        }
        for (const p of parts(gone)) stmts.push(db.prepare(`DELETE FROM file_object WHERE key IN (${marks(p.length)})`).bind(...p));
        if (stmts.length) await db.batch(stmts);
      } catch (e) {
        this.redo(keys!);
        throw e;
      }
      for (const k of behind) this.o.sql.exec("DELETE FROM file_index_redo WHERE key = ?", k);
    });
    this.d1Queue = run.catch((e) => {
      console.error("file index: D1's copy behind", String(e).slice(0, 200));
      try {
        this.o.sql.exec("UPDATE file_index_state SET d1_behind = d1_behind + 1 WHERE id = 1");
      } catch {}
    });
    this.o.background(this.d1Queue);
  }

  /** Copy the next pages of D1's rows into the DO; when every row is here
   *  and nothing waits in redo, the DO decides from then on ("do"). Safe to
   *  call again at any time (the cron does). */
  async backfill(o: BackfillOptions = {}): Promise<BackfillAnswer> {
    const pageSize = Math.max(1, Math.min(o.pageSize ?? BACKFILL_PAGE, 1000));
    const pages = Math.max(1, o.pages ?? BACKFILL_PAGES);
    const start = `${this.o.companyId}/`;
    const end = `${this.o.companyId}0`;
    let used = 0;
    for (let i = 0; i < pages && this.state().mode !== "do"; i++) {
      used++;
      const last = await this.turn(async (late) => {
        if (this.state().mode === "do") return true;
        // Keys D1 changed without the DO hearing of it: first
        const redo = [...this.o.sql.exec("SELECT key FROM file_index_redo ORDER BY key LIMIT ?", pageSize)].map((r) => String(r.key));
        if (redo.length) {
          const got = await d1Rows(this.o.db, redo);
          if (late()) return false;
          this.rows.mirror(redo, got);
          for (const k of redo) this.o.sql.exec("DELETE FROM file_index_redo WHERE key = ?", k);
          return false;
        }
        const s = this.state();
        if (s.mode === "d1") this.setState({ mode: "copy", cursor: "", copied: 0 });
        const cursor = this.state().cursor ?? "";
        const r = await this.o.db
          .prepare(`SELECT ${ROW_COLS} FROM file_object WHERE key >= ? AND key < ? AND key > ? AND company_id = ? ORDER BY key LIMIT ?`)
          .bind(start, end, cursor, this.o.companyId, pageSize)
          .all<Record<string, unknown>>();
        // Others went on meanwhile: this page may be older than they are
        if (late()) return false;
        const rows = (r.results || []).map(asRow);
        const full = rows.length === pageSize;
        this.rows.replaceRange(cursor, full ? rows[rows.length - 1].key : null, rows);
        const copied = this.state().copied + rows.length;
        if (full) {
          this.setState({ cursor: rows[rows.length - 1].key, copied });
          return false;
        }
        // Every row is here: the cursor past the last key (a later call
        // copies nothing more), the mode once redo is empty
        this.setState({ cursor: end, copied });
        if (this.redoCount() || this.stuck) return false;
        this.setState({ mode: "do" });
        console.log(JSON.stringify({ file_index_moved: this.o.companyId, files: this.rows.sum().files, bytes: this.rows.sum().bytes }));
        return true;
      });
      if (last) break;
    }
    const s = this.state();
    return { mode: s.mode, copied: s.copied, redo: this.redoCount(), pages: used, ...this.rows.sum() };
  }
}

// ---------- The company DO's door (CompanyDO.fileIndex) ----------

/** What the door needs of its object. */
export interface FileIndexDoorOptions {
  sql: Sql;
  db: D1Database;
  /** The company this object is (storage "companyId"); undefined: never
   *  was one, or wiped */
  storedCompanyId: () => Promise<string | undefined>;
  /** Deleted, its storage being wiped */
  destroyed: () => Promise<boolean>;
  background: (p: Promise<unknown>) => void;
  turnMs?: number;
}

/** The door in the company DO: its host, or D1 alone for a deleted company
 *  (wiped, or being wiped) and an object that never was a company: those
 *  get no tables. */
export class FileIndexObject implements FileIndexDoor {
  private host?: FileIndexHost;
  constructor(private o: FileIndexDoorOptions) {}
  private async hostFor(companyId: string): Promise<FileIndexHost | null> {
    const [stored, destroyed] = await Promise.all([this.o.storedCompanyId(), this.o.destroyed()]);
    if (destroyed || !stored) {
      this.host = undefined;
      return null;
    }
    if (stored !== companyId) throw new Error("file index: not this company's object");
    return (this.host ??= new FileIndexHost({ sql: this.o.sql, db: this.o.db, companyId, background: this.o.background, turnMs: this.o.turnMs }));
  }
  async fileIndex(companyId: string, op: FileIndexOp): Promise<unknown> {
    const host = await this.hostFor(String(companyId));
    return host ? host.run(op) : d1Run(this.o.db, String(companyId))(op);
  }
  async fileIndexBackfill(companyId: string, o: BackfillOptions = {}): Promise<BackfillAnswer> {
    const host = await this.hostFor(String(companyId));
    if (!host) return { mode: "gone", copied: 0, redo: 0, pages: 0, files: 0, bytes: 0 };
    return host.backfill(o);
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

/** The table isn't there yet (migration 0148 still to run): nothing moves. */
const noIndexTable = (e: unknown) => /no such table: (main\.)?file_index\b/i.test(String(e));

/** Move the next companies' rows into their DOs; the central row
 *  (file_index, migration 0148) says where each is: copying, done (its DO
 *  decides), gone (a deleted company), failed (tried again next run).
 *  Before migration 0148: nothing. */
export async function moveFileIndexes(
  env: { DB: D1Database; COMPANY_DO: DurableObjectNamespace },
  o: { companies?: number; pages?: number; perCompany?: number; pageSize?: number } = {}
): Promise<{ company: string; mode: BackfillAnswer["mode"] | "failed"; copied: number }[]> {
  let todo: string[];
  try {
    todo = (
      await env.DB.prepare(
        `SELECT c.company_id FROM (${FILE_COMPANIES_SQL}) c LEFT JOIN file_index i ON i.company_id = c.company_id
         WHERE i.state IS NULL OR i.state NOT IN ('done', 'gone') ORDER BY i.updated_at IS NOT NULL, i.updated_at LIMIT ?`
      )
        .bind(o.companies ?? MOVE_COMPANIES_PER_RUN)
        .all<{ company_id: string }>()
    ).results.map((r) => String(r.company_id));
  } catch (e) {
    if (noIndexTable(e)) return [];
    throw e;
  }
  const out: { company: string; mode: BackfillAnswer["mode"] | "failed"; copied: number }[] = [];
  let left = o.pages ?? MOVE_PAGES_PER_RUN;
  for (const companyId of todo) {
    if (left <= 0) break;
    let state: string;
    let a: BackfillAnswer | null = null;
    try {
      const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as FileIndexDoor;
      a = await stub.fileIndexBackfill(companyId, { pages: Math.min(o.perCompany ?? MOVE_PAGES_PER_COMPANY, left), pageSize: o.pageSize });
      left -= Math.max(1, a.pages);
      state = a.mode === "do" ? "done" : a.mode === "gone" ? "gone" : "copying";
      out.push({ company: companyId, mode: a.mode, copied: a.copied });
    } catch (e) {
      left--;
      console.error("file index move failed", companyId, String(e).slice(0, 200));
      state = "failed";
      out.push({ company: companyId, mode: "failed", copied: 0 });
    }
    await env.DB.prepare(
      `INSERT INTO file_index (company_id, state, copied, files, bytes, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(company_id) DO UPDATE SET state = excluded.state, copied = excluded.copied, files = excluded.files, bytes = excluded.bytes, updated_at = excluded.updated_at`
    )
      .bind(companyId, state, a?.copied ?? 0, a?.files ?? null, a?.bytes ?? null, new Date().toISOString())
      .run()
      .catch((e) => console.error("file index row not written", String(e).slice(0, 200)));
  }
  return out;
}
