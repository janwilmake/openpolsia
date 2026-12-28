// The index of a company's files in R2: one row per stored file (key, size,
// ver, updated_at), what the quota, the bash tree, a move and the billing
// read. It lives in each company's own Durable Object (table file_object in
// the DO's SQLite, its count and bytes kept in file_sum), so the central
// database doesn't grow with files (Jan, 14 Dec 2026). It moved there from
// D1's file_object (migration 0022), which goes (0153).
//
// Every read and write of a company's rows goes through its company DO
// (CompanyDO.fileIndex, FileIndexHost below), which decides: the quota
// check is one synchronous step in the DO. When its count or bytes change,
// the DO writes them to D1's file_total (file-total.ts) in the background,
// for what reads many companies at once (/dashboard, the repo list); a
// write that fails is tried again with the next change and when the object
// wakes (file_total_sent: what D1 has).
//
// A deleted company's object (wiped, or being wiped) gets no tables: its
// index is empty and takes no new files.

import { writeFileTotal } from "../../platform/file-total";
import { companyDo } from "../../platform/company-region";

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
/** One fix of the reconcile (files-cron.ts reconcileFileUsage): a row that
 *  wasn't changed since it was read (was: its updated_at) gets size, or
 *  goes (size null); or a row R2 holds and the index doesn't (add) */
export type FileFix = { key: string; was: string; size: number | null } | { key: string; add: number };

export type FileIndexOp =
  | { op: "reserve"; key: string; size: number; quota: number | null; ver: string; at: string }
  | { op: "rollback"; key: string; ver: string; old: { size: number; ver: string } | null; at: string }
  | { op: "forget"; keys: string[]; before?: string }
  | { op: "rows"; keys: string[] }
  | { op: "put"; rows: { key: string; size: number; ver: string }[]; at: string }
  | { op: "rename"; from: string; to: string; at: string }
  | { op: "range"; from: string; to: string; after?: string; limit: number; since?: string; until?: string }
  | { op: "rangeTotal"; from: string; to: string; before?: string }
  | { op: "total" }
  | { op: "forgetPrefix"; prefix: string; until: string }
  | { op: "fix"; fixes: FileFix[]; at: string }
  | { op: "recount"; at: string; minAgeMs?: number };

/** What answers an op: the DO, or the DO's RPC door */
export type FileIndexRun = (op: FileIndexOp) => Promise<unknown>;

/** The typed face of an index (one company's rows). */
export class FileIndex {
  constructor(readonly run: FileIndexRun) {}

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
  /** These keys are gone: their rows too (with before, ISO, only those last
   *  written before it: a write under way has its row already). The bytes
   *  they counted. */
  async forget(keys: string[], before?: string): Promise<number> {
    if (!keys.length) return 0;
    return Number(await this.run({ op: "forget", keys, ...(before ? { before } : {}) })) || 0;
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
  /** Rows with from <= key < to (and key > after), by key; with since,
   *  only those written at or after it (updated_at, ISO), and with until
   *  before that */
  async range(from: string, to: string, limit: number, after?: string, since?: string, until?: string): Promise<FileRow[]> {
    return (await this.run({ op: "range", from, to, limit, ...(after ? { after } : {}), ...(since ? { since } : {}), ...(since && until ? { until } : {}) })) as FileRow[];
  }
  /** Files and bytes with from <= key < to; with before, only those last
   *  written before it (updated_at, ISO) */
  async rangeTotal(from: string, to: string, before?: string): Promise<{ files: number; bytes: number }> {
    return (await this.run({ op: "rangeTotal", from, to, ...(before ? { before } : {}) })) as { files: number; bytes: number };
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
  /** Count again: how far off the kept total was (null: right), or
   *  skipped: counted less than minAgeMs ago (by whoever decides). */
  async recount(minAgeMs = 0, now = Date.now()): Promise<RecountAnswer> {
    return (await this.run({ op: "recount", at: new Date(now).toISOString(), ...(minAgeMs ? { minAgeMs } : {}) })) as RecountAnswer;
  }
}

export type RecountAnswer = { skipped: true } | { skipped?: false; off: { files: number; bytes: number } | null };

/** The company DO's door for this (CompanyDO.fileIndex). */
export interface FileIndexDoor {
  fileIndex(companyId: string, op: FileIndexOp): Promise<unknown>;
}
export interface FileIndexEnv {
  DB: D1Database;
  COMPANY_DO?: DurableObjectNamespace;
}
export type FileTotals = { files: number; bytes: number };
const noDoor: FileIndexRun = async () => {
  throw new Error("file index: no company object (COMPANY_DO)");
};

/** A company's index: through its company DO. */
export function fileIndex(env: FileIndexEnv, companyId: string): FileIndex {
  const stub = (env.COMPANY_DO ? companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO }, companyId) : undefined) as unknown as Partial<FileIndexDoor> | undefined;
  if (typeof stub?.fileIndex === "function") return new FileIndex((op) => stub.fileIndex!(companyId, op));
  return new FileIndex(noDoor);
}

/** The ops serving needs (the rest: the second part's, coldLocal) */
const HOT = new Set<FileIndexOp["op"]>(["reserve", "rollback", "forget", "rows", "put", "rename", "total"]);
/** The ops that change nothing */
const READS = new Set<FileIndexOp["op"]>(["rows", "range", "rangeTotal", "total"]);
/** The second part's half (file-index-cold.ts): the ops only crons,
 *  cleanups and the tools ask for. The company DO passes its loader. */
export type ColdLoader = () => Promise<Pick<typeof import("./file-index-cold"), "coldLocal">>;

// ---------- The company DO's own table ----------

/** The part of the DO's SqlStorage used here (also Node's SQLite in tests). */
export type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };

// The tables, one string:
//   file_object     the rows (company_id: this company)
//   file_sum        their count and bytes, kept in step; counted_at: the
//                   last recount
//   file_total_sent what D1's file_total last got from here
//   file_index_state  the move's mode, "do" for an object made now: the
//                   code from before this (a revert) then lets it decide,
//                   instead of reading D1, which never had its rows
// (file_index_redo*: the move's, left in the objects that took part in it.)
export const ROW_COLS = "key, size, ver, updated_at";
export const asRow = (r: Record<string, unknown>): FileRow => ({ key: String(r.key), size: Number(r.size) || 0, ver: String(r.ver), updated_at: String(r.updated_at) });
export const FILE_INDEX_SQL = `CREATE TABLE IF NOT EXISTS file_object (key TEXT PRIMARY KEY, company_id TEXT NOT NULL, size INTEGER NOT NULL, ver TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS file_sum (id INTEGER PRIMARY KEY CHECK (id = 1), files INTEGER NOT NULL, bytes INTEGER NOT NULL, counted_at TEXT); INSERT OR IGNORE INTO file_sum (id, files, bytes) VALUES (1, 0, 0); CREATE TABLE IF NOT EXISTS file_total_sent (id INTEGER PRIMARY KEY CHECK (id = 1), files INTEGER NOT NULL, bytes INTEGER NOT NULL, at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS file_index_state (id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL, cursor TEXT, copied INTEGER NOT NULL DEFAULT 0, d1_behind INTEGER NOT NULL DEFAULT 0, changed_at TEXT NOT NULL); INSERT OR IGNORE INTO file_index_state (id, mode, cursor, copied, changed_at) VALUES (1, 'do', NULL, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));`;

export const one = (sql: Sql, q: string, ...a: unknown[]) => ([...sql.exec(q, ...a)][0] as Record<string, unknown> | undefined) ?? null;

/** The DO's rows, kept with their sum (file_sum) in step: every change of
 *  file_object here goes through set() and drop(). */
export class LocalFileRows {
  constructor(
    readonly sql: Sql,
    readonly companyId: string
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
      `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`,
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
  range(from: string, to: string, limit: number, after = "", since?: string, until?: string): FileRow[] {
    if (since && until) return [...this.sql.exec(rangeSql(from, after).replace(" ORDER BY", " AND updated_at >= ?4 AND updated_at < ?5 ORDER BY"), lowerBound(from, after).key, to, limit, since, until)].map(asRow);
    if (since) return [...this.sql.exec(rangeSql(from, after).replace(" ORDER BY", " AND updated_at >= ?4 ORDER BY"), lowerBound(from, after).key, to, limit, since)].map(asRow);
    return [...this.sql.exec(rangeSql(from, after), lowerBound(from, after).key, to, limit)].map(asRow);
  }
  /** When it was last counted in full (recount) */
  countedAt(): string | null {
    const r = one(this.sql, "SELECT counted_at FROM file_sum WHERE id = 1")?.counted_at;
    return typeof r === "string" ? r : null;
  }
  /** An op on the DO's rows, the DO deciding (the ones serving needs; the
   *  rest: coldLocal in file-index-cold.ts). */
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
        for (const k of op.keys) if (!op.before || (this.get(k)?.updated_at ?? "") < op.before) bytes += this.drop(k);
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
      case "total":
        return this.sum().bytes;
      default:
        throw new Error(`file index: ${op.op} is the second part's (coldLocal)`);
    }
  }
}

// ---------- The host in the company DO ----------

/** One lower bound on key. With both `key >= from` and `key > after`,
 *  SQLite seeks with the first and checks the second row by row: a page
 *  read every row from `from` on. */
export function lowerBound(from: string, after: string | null | undefined): { op: ">" | ">="; key: string } {
  return after && after >= from ? { op: ">", key: after } : { op: ">=", key: from };
}
/** Rows of a range in key order: ?1 the lower bound, ?2 the end, ?3 the limit. */
export function rangeSql(from: string, after: string | null | undefined): string {
  return `SELECT ${ROW_COLS} FROM file_object WHERE key ${lowerBound(from, after).op} ?1 AND key < ?2 ORDER BY key LIMIT ?3`;
}

/** Every key that starts with `prefix` is >= prefix and < prefixEnd(prefix)
 *  (the last character one up): a walk of the primary key. */
export function prefixEnd(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

export interface FileIndexHostOptions {
  sql: Sql;
  db: D1Database;
  companyId: string;
  /** ctx.waitUntil: D1's copy of the totals */
  background: (p: Promise<unknown>) => void;
  /** The second part's half (file-index-cold.ts) */
  cold: ColdLoader;
  /** D1's totals at most this often (FILE_TOTAL_EVERY_MS; tests: less) */
  totalEveryMs?: number;
}

/** D1's file_total of a company at most once a minute: a move or an import
 *  changes the totals with every file (23 Dec 2026: 666,000 files would
 *  have been as many writes to one row of the shared D1). The last change
 *  always goes, at most a minute late; /dashboard's Files count and the
 *  repo list may lag that long. The quota and billing read the DO itself. */
export const FILE_TOTAL_EVERY_MS = 60_000;

/** One company's index in its DO, and its totals to D1. */
export class FileIndexHost {
  readonly rows: LocalFileRows;
  private sending: Promise<void> | null = null;
  private again = false;
  constructor(readonly o: FileIndexHostOptions) {
    this.rows = new LocalFileRows(o.sql, o.companyId);
    // Woken with totals D1 hasn't got (a write that failed, an eviction
    // before it, or an object from before file_total_sent): they go now
    if (!this.sentIsCurrent()) this.background();
  }

  get companyId() {
    return this.o.companyId;
  }

  async run(op: FileIndexOp): Promise<unknown> {
    if (READS.has(op.op)) return HOT.has(op.op) ? this.rows.run(op) : (await this.o.cold()).coldLocal(this.rows, op);
    const cold = HOT.has(op.op) ? null : await this.o.cold();
    const out = cold ? cold.coldLocal(this.rows, op) : this.rows.run(op);
    // (a write on its way: one more after it, whatever D1 had before)
    if (this.sending || !this.sentIsCurrent()) this.background();
    return out;
  }

  /** What D1's file_total last got from here */
  sent(): FileTotals | null {
    const r = one(this.o.sql, "SELECT files, bytes FROM file_total_sent WHERE id = 1");
    return r ? { files: Number(r.files) || 0, bytes: Number(r.bytes) || 0 } : null;
  }
  /** When D1 last got them (0: never, or not known) */
  private sentAt(): number {
    const at = one(this.o.sql, "SELECT at FROM file_total_sent WHERE id = 1")?.at;
    return at ? Date.parse(String(at)) || 0 : 0;
  }
  private sentIsCurrent(): boolean {
    const s = this.sent();
    const now = this.rows.sum();
    return !!s && s.files === now.files && s.bytes === now.bytes;
  }

  /** The totals to D1: one write at a time, always what the rows hold when
   *  it goes (a change meanwhile: one more write after it). Rejects when
   *  D1's write fails. */
  sendTotals(): Promise<void> {
    this.again = true;
    if (this.sending) return this.sending;
    // (set before the body starts: a throw in it can't leave it set)
    const run = Promise.resolve().then(async () => {
      try {
        while (this.again) {
          this.again = false;
          if (this.sentIsCurrent()) continue;
          // (at most once per FILE_TOTAL_EVERY_MS; what changes
          // while it waits goes with this write)
          const wait = this.sentAt() + (this.o.totalEveryMs ?? FILE_TOTAL_EVERY_MS) - Date.now();
          if (wait > 0) {
            await new Promise((r) => setTimeout(r, wait));
            this.again = true;
            continue;
          }
          const t = this.rows.sum();
          await writeFileTotal(this.o.db, this.o.companyId, { ...t, countedAt: this.rows.countedAt() });
          this.o.sql.exec(
            "INSERT INTO file_total_sent (id, files, bytes, at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET files = excluded.files, bytes = excluded.bytes, at = excluded.at",
            t.files,
            t.bytes,
            new Date().toISOString()
          );
        }
      } finally {
        // (synchronously after the last check of `again`: a change that
        // comes after it starts a new run)
        this.sending = null;
      }
    });
    this.sending = run;
    return run;
  }
  private background() {
    this.o.background(this.sendTotals().catch((e) => console.error(JSON.stringify({ file_total_not_written: this.o.companyId, error: String(e).slice(0, 200) }))));
  }
}


// ---------- The company DO's door (CompanyDO.fileIndex) ----------

/** A deleted company's index (its object wiped or being wiped): empty, and
 *  it takes no new files. */
function goneRun(op: FileIndexOp): unknown {
  switch (op.op) {
    case "rows":
    case "range":
      return [];
    case "rangeTotal":
      return { files: 0, bytes: 0 };
    case "total":
    case "forget":
      return 0;
    case "recount":
      return { off: null } satisfies RecountAnswer;
    case "reserve":
    case "put":
    case "rename":
      throw new Error("file index: this company was deleted");
    default:
      return null;
  }
}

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
  /** The cold ops (file-index-cold.ts): the crons, cleanups and tools
   *  need them, so they come with the Worker's second part */
  cold: ColdLoader;
  /** D1's totals at most this often (default FILE_TOTAL_EVERY_MS) */
  totalEveryMs?: number;
}

/** The door in the company DO: its host, or none for a deleted company
 *  (wiped, or being wiped): those get no tables. An object that doesn't
 *  know its company (no /init) is the company it is named for, if D1 has
 *  that company (also in the trash). */
export class FileIndexObject implements FileIndexDoor {
  private host?: FileIndexHost;
  constructor(private o: FileIndexDoorOptions) {}
  /** Is this object that company's (and not deleted)? */
  private async isCompany(companyId: string): Promise<boolean> {
    const [stored, destroyed] = await Promise.all([this.o.storedCompanyId(), this.o.destroyed()]);
    if (destroyed) {
      this.host = undefined;
      return false;
    }
    if (stored && stored !== companyId) throw new Error("file index: not this company's object");
    if (stored || this.host?.companyId === companyId) return true;
    return !!(await this.o.db.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?1 UNION ALL SELECT 1 FROM company_trash WHERE company_id = ?1`).bind(companyId).first());
  }
  private async hostFor(companyId: string): Promise<FileIndexHost | null> {
    if (!(await this.isCompany(companyId))) return null;
    if (this.host?.companyId === companyId) return this.host;
    return (this.host = new FileIndexHost({ sql: this.o.sql, db: this.o.db, companyId, background: this.o.background, cold: this.o.cold, totalEveryMs: this.o.totalEveryMs }));
  }
  async fileIndex(companyId: string, op: FileIndexOp): Promise<unknown> {
    const host = await this.hostFor(String(companyId));
    return host ? host.run(op) : goneRun(op);
  }
}
