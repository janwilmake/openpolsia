// A Durable Object's own storage, copied in pages to its copy in another
// region (the region move, research/eu-region.md): every SQLite table with
// its rows (rowid kept), its indexes, views and triggers (made after the
// rows, so no trigger fires for them), sqlite_sequence, and every key of the
// key-value API. Cloudflare's own tables (_cf_*) and SQLite's (sqlite_*) are
// not data; the move's own keys (REGION_MOVE_PREFIX) and table
// (REGION_MOVE_TABLE) stay in the old object. The values go between the two
// objects by RPC (structured clone): a Date, a Map or bytes arrive as they
// were.
//
// The company object is frozen while this runs (its hold refuses every
// other call), so an export page after page sees one state; a WITHOUT ROWID
// table is paged by OFFSET for that reason.
import { REGION_MOVE_PREFIX } from "./company-region";

/** The old object's list of its apps' objects being moved (region-move-object.ts) */
export const REGION_MOVE_TABLE = "region_move_object";
/** The new object's mark: holds the move's id from its first import on */
export const REGION_MOVE_MARK = REGION_MOVE_PREFIX + "in";

export const STORAGE_PAGE = {
  /** Rows read at once from one table */
  rows: 500,
  /** Keys read at once */
  keys: 128,
  /** A page's size at most (about: the rows' JSON) */
  maxBytes: 2_000_000
};

export interface StorageTable {
  name: string;
  sql: string;
  cols: string[];
  rowid: boolean;
}
export interface StorageSchema {
  tables: StorageTable[];
  /** Indexes, views and triggers, in sqlite_master's order */
  others: { type: string; name: string; sql: string }[];
  seq: { name: string; seq: number }[];
}
export interface StorageCursor {
  phase: "rows" | "kv" | "done";
  t: number;
  /** rowid (or OFFSET for a WITHOUT ROWID table) of the last row sent */
  after: number | null;
  kv: string | null;
  tables: { name: string; cols: string[]; rowid: boolean }[];
}
export interface StorageRows {
  table: string;
  cols: string[];
  rowid: boolean;
  rows: unknown[][];
}
export interface StoragePage {
  rows: StorageRows[];
  kv: [string, unknown][];
  cursor: StorageCursor | null;
}
export interface StorageCounts {
  tables: Record<string, { rows: number; bytes: number }>;
  kv: number;
}

type Sql = { exec(q: string, ...b: unknown[]): { toArray(): any[]; [Symbol.iterator](): Iterator<any> } & Iterable<any> };
export interface MoveStorage {
  sql: Sql;
  list(o: { startAfter?: string; limit: number; prefix?: string }): Promise<Map<string, unknown>>;
  put(entries: Record<string, unknown>): Promise<void>;
  get(key: string): Promise<unknown>;
  deleteAll(): Promise<void>;
  transactionSync<T>(fn: () => T): T;
}

const q = (name: string) => `"${String(name).replace(/"/g, '""')}"`;
const VIRTUAL = /^\s*CREATE\s+VIRTUAL\s+TABLE/i;

/** A table or schema object that is data (not SQLite's, Cloudflare's or the move's). */
function ours(name: string, tbl: string): boolean {
  for (const n of [name, tbl]) if (n.startsWith("sqlite_") || n.startsWith("_cf_") || n === REGION_MOVE_TABLE) return false;
  return true;
}

function objects(sql: Sql): { type: string; name: string; tbl_name: string; sql: string }[] {
  return sql
    .exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid")
    .toArray()
    .filter((o) => ours(String(o.name), String(o.tbl_name)));
}

/** The stored columns (not generated ones: they can't be written) */
function columns(sql: Sql, table: string): string[] {
  return sql
    .exec(`PRAGMA table_xinfo(${q(table)})`)
    .toArray()
    .filter((c) => !(Number(c.hidden) >= 1))
    .map((c) => String(c.name));
}

/** The bytes of a table's values: a sum per 20 columns (SQLite refuses an
 *  expression nested over 100 deep, and every + is a level) */
function bytesSql(cols: string[]): string {
  if (!cols.length) return "0";
  const sums: string[] = [];
  for (let i = 0; i < cols.length; i += 20) sums.push(`IFNULL(SUM(${cols.slice(i, i + 20).map((c) => `IFNULL(length(CAST(${q(c)} AS BLOB)), 0)`).join(" + ")}), 0)`);
  return sums.join(" + ");
}

const withoutRowid = (stmt: string) => /\bWITHOUT\s+ROWID\b/i.test(stmt);

/** Each table's rows and bytes (the stored values' length), and the keys. */
export async function storageCounts(s: MoveStorage): Promise<StorageCounts> {
  const tables: StorageCounts["tables"] = {};
  for (const o of objects(s.sql)) {
    if (o.type !== "table") continue;
    const r = s.sql.exec(`SELECT COUNT(*) AS n, ${bytesSql(columns(s.sql, o.name))} AS b FROM ${q(o.name)}`).toArray()[0];
    tables[o.name] = { rows: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
  }
  let kv = 0;
  let after: string | undefined;
  for (;;) {
    const page = await s.list(after === undefined ? { limit: 1000 } : { startAfter: after, limit: 1000 });
    for (const k of page.keys()) {
      after = k;
      if (!k.startsWith(REGION_MOVE_PREFIX)) kv++;
    }
    if (page.size < 1000) break;
  }
  return { tables, kv };
}

/** Does it hold data (a table of its own, or a key that isn't the move's)? */
export async function storageHasData(s: MoveStorage): Promise<boolean> {
  if (objects(s.sql).some((o) => o.type === "table")) return true;
  for (const k of (await s.list({ limit: 10 })).keys()) if (!k.startsWith(REGION_MOVE_PREFIX)) return true;
  return false;
}

/** Two counts the same? A list of what differs (empty: the same). */
export function countsDiffer(a: StorageCounts, b: StorageCounts): string[] {
  const out: string[] = [];
  for (const t of new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])) {
    const x = a.tables[t];
    const y = b.tables[t];
    if (!x || !y) out.push(`${t}: ${x ? "missing in the copy" : "only in the copy"}`);
    else if (x.rows !== y.rows || x.bytes !== y.bytes) out.push(`${t}: ${x.rows} rows (${x.bytes} bytes), the copy ${y.rows} (${y.bytes})`);
  }
  if (a.kv !== b.kv) out.push(`keys: ${a.kv}, the copy ${b.kv}`);
  return out;
}

/** Tables a foreign key points at before the tables that point (their
 *  rows are in first, page by page). */
function parentsFirst<T extends { name: string }>(sql: Sql, tables: T[]): T[] {
  const names = new Set(tables.map((t) => t.name));
  const out: T[] = [];
  const done = new Set<string>();
  const busy = new Set<string>();
  const visit = (t: T) => {
    if (done.has(t.name) || busy.has(t.name)) return;
    busy.add(t.name);
    let fk: any[] = [];
    try {
      fk = sql.exec(`PRAGMA foreign_key_list(${q(t.name)})`).toArray();
    } catch {}
    for (const f of fk) {
      const d = tables.find((x) => x.name === String(f.table));
      if (d && d.name !== t.name && names.has(d.name)) visit(d);
    }
    busy.delete(t.name);
    done.add(t.name);
    out.push(t);
  };
  tables.forEach(visit);
  return out;
}

/** The first page: the schema and the cursor for the rows. Refuses a
 *  virtual table (none is made in a company object: a copy of one would
 *  need its own way). */
export function storageSchema(s: MoveStorage): { schema: StorageSchema; cursor: StorageCursor } {
  const all = objects(s.sql);
  const bad = all.find((o) => o.type === "table" && VIRTUAL.test(o.sql));
  if (bad) throw new Error(`the table ${bad.name} is a virtual table: the move doesn't copy those.`);
  const tables = parentsFirst(s.sql, all.filter((o) => o.type === "table")).map((o) => ({ name: o.name, sql: o.sql, cols: columns(s.sql, o.name), rowid: !withoutRowid(o.sql) }));
  let seq: { name: string; seq: number }[] = [];
  try {
    seq = s.sql.exec("SELECT name, seq FROM sqlite_sequence").toArray().map((r) => ({ name: String(r.name), seq: Number(r.seq) }));
  } catch {
    // (no AUTOINCREMENT table)
  }
  const others = all.filter((o) => o.type !== "table").map((o) => ({ type: o.type, name: o.name, sql: o.sql }));
  return {
    schema: { tables, others, seq },
    cursor: { phase: tables.length ? "rows" : "kv", t: 0, after: null, kv: null, tables: tables.map((t) => ({ name: t.name, cols: t.cols, rowid: t.rowid })) }
  };
}

/** The next page after the cursor: rows table by table, then the keys; up
 *  to maxBytes (about). cursor null in the answer: that was the last. */
export async function storageExport(s: MoveStorage, cursor: StorageCursor, maxBytes = STORAGE_PAGE.maxBytes): Promise<StoragePage> {
  const cur: StorageCursor = JSON.parse(JSON.stringify(cursor));
  const out: StoragePage = { rows: [], kv: [], cursor: null };
  let bytes = 0;
  const size = (v: unknown) => (v instanceof ArrayBuffer ? v.byteLength : typeof v === "string" ? v.length * 2 : 8);
  while (cur.phase !== "done" && bytes < maxBytes) {
    if (cur.phase === "rows") {
      const t = cur.tables[cur.t];
      if (!t) {
        cur.phase = "kv";
        continue;
      }
      const cols = t.cols.map(q).join(", ");
      const list = t.rowid
        ? s.sql.exec(`SELECT rowid AS __move_rid${cols ? ", " + cols : ""} FROM ${q(t.name)}${cur.after === null ? "" : " WHERE rowid > ?"} ORDER BY rowid LIMIT ${STORAGE_PAGE.rows}`, ...(cur.after === null ? [] : [cur.after])).toArray()
        : s.sql.exec(`SELECT ${cols || "*"} FROM ${q(t.name)} LIMIT ${STORAGE_PAGE.rows} OFFSET ${Number(cur.after || 0)}`).toArray();
      const page: StorageRows = { table: t.name, cols: t.cols, rowid: t.rowid, rows: [] };
      for (const r of list) {
        const row = t.rowid ? [r.__move_rid] : [];
        for (const c of t.cols) row.push(r[c]);
        page.rows.push(row);
        bytes += row.reduce((n: number, v) => n + size(v), 16);
        cur.after = t.rowid ? Number(r.__move_rid) : Number(cur.after || 0) + 1;
        if (bytes >= maxBytes) break;
      }
      if (page.rows.length) out.rows.push(page);
      if (list.length < STORAGE_PAGE.rows && page.rows.length === list.length) {
        cur.t++;
        cur.after = null;
      }
      continue;
    }
    if (cur.phase === "kv") {
      // (up to maxBytes here too: a value may be 2 MB, a page of them past
      // what one RPC carries; the next page starts after the last key sent)
      const page = await s.list(cur.kv === null ? { limit: STORAGE_PAGE.keys } : { startAfter: cur.kv, limit: STORAGE_PAGE.keys });
      let all = true;
      for (const [k, v] of page) {
        if (bytes >= maxBytes) {
          all = false;
          break;
        }
        cur.kv = k;
        if (k.startsWith(REGION_MOVE_PREFIX)) continue;
        out.kv.push([k, v]);
        bytes += k.length * 2 + approxSize(v);
      }
      if (all && page.size < STORAGE_PAGE.keys) cur.phase = "done";
      continue;
    }
  }
  out.cursor = cur.phase === "done" ? null : cur;
  return out;
}

function approxSize(v: unknown): number {
  if (v instanceof ArrayBuffer) return v.byteLength;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  if (typeof v === "string") return v.length * 2;
  try {
    return JSON.stringify(v)?.length ?? 8;
  } catch {
    return 1024;
  }
}

/** The import's steps in the new object. begin: emptied (only one that is
 *  empty, or holds this move's earlier try), then marked with the move's
 *  id; tables; rows (one page in one transaction, rowid kept); kv; finish:
 *  indexes, views and triggers, sqlite_sequence, and the counts. */
export type ImportStep =
  | { phase: "begin"; moveId: string }
  | { phase: "tables"; moveId: string; tables: StorageTable[] }
  | { phase: "rows"; moveId: string; rows: StorageRows[] }
  | { phase: "kv"; moveId: string; kv: [string, unknown][] }
  | { phase: "finish"; moveId: string; others: StorageSchema["others"]; seq: StorageSchema["seq"] };

export async function storageImport(s: MoveStorage, step: ImportStep): Promise<{ ok: true; counts?: StorageCounts; rows?: number }> {
  const mark = (await s.get(REGION_MOVE_MARK)) as string | undefined;
  if (step.phase === "begin") {
    if (mark !== step.moveId && (await storageHasData(s))) throw new Error(`the new object holds data that isn't this move's (${mark ? "another move: " + mark : "no move's"}): look at it by hand.`);
    await emptyStorage(s);
    await s.put({ [REGION_MOVE_MARK]: step.moveId });
    return { ok: true };
  }
  if (mark !== step.moveId) throw new Error("the new object isn't this move's copy (begin first).");
  if (step.phase === "tables") {
    s.transactionSync(() => {
      for (const t of step.tables) {
        if (VIRTUAL.test(t.sql) || !/^\s*CREATE\s+TABLE\b/i.test(t.sql)) throw new Error(`${t.name}: not a CREATE TABLE statement.`);
        s.sql.exec(t.sql);
      }
    });
    return { ok: true };
  }
  if (step.phase === "rows") {
    let n = 0;
    s.transactionSync(() => {
      try {
        s.sql.exec("PRAGMA defer_foreign_keys = ON");
      } catch {}
      for (const page of step.rows) {
        const cols = (page.rowid ? ["rowid"] : []).concat(page.cols);
        // OR REPLACE: a page imported again (a step that failed after it, asked
        // again) is the same rows, not an error
        const stmt = `INSERT OR REPLACE INTO ${q(page.table)} (${cols.map((c) => (c === "rowid" && page.rowid ? "rowid" : q(c))).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
        for (const row of page.rows) {
          s.sql.exec(stmt, ...row);
          n++;
        }
      }
    });
    return { ok: true, rows: n };
  }
  if (step.phase === "kv") {
    for (let i = 0; i < step.kv.length; i += STORAGE_PAGE.keys) {
      const o: Record<string, unknown> = {};
      for (const [k, v] of step.kv.slice(i, i + STORAGE_PAGE.keys)) if (!k.startsWith(REGION_MOVE_PREFIX)) o[k] = v;
      if (Object.keys(o).length) await s.put(o);
    }
    return { ok: true };
  }
  if (step.phase === "finish") {
    s.transactionSync(() => {
      for (const o of step.others) {
        if (!new RegExp(`^\\s*CREATE\\s+(UNIQUE\\s+)?${o.type}\\b`, "i").test(o.sql)) throw new Error(`${o.name}: not a CREATE ${o.type.toUpperCase()} statement.`);
        s.sql.exec(o.sql);
      }
      if (step.seq.length) {
        for (const x of step.seq) {
          s.sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", x.name);
          s.sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", x.name, x.seq);
        }
      }
    });
    return { ok: true, counts: await storageCounts(s) };
  }
  throw new Error("Unknown import phase.");
}

/** Everything gone: tables (triggers and views first), keys, the alarm. */
export async function emptyStorage(s: MoveStorage): Promise<void> {
  s.transactionSync(() => {
    // (a table a foreign key points at goes after the tables that point)
    try {
      s.sql.exec("PRAGMA defer_foreign_keys = ON");
    } catch {}
    const all = objects(s.sql);
    for (const type of ["trigger", "view"]) for (const o of all) if (o.type === type) s.sql.exec(`DROP ${type.toUpperCase()} IF EXISTS ${q(o.name)}`);
    for (const o of parentsFirst(s.sql, all.filter((x) => x.type === "table")).reverse()) s.sql.exec(`DROP TABLE IF EXISTS ${q(o.name)}`);
    try {
      s.sql.exec("DELETE FROM sqlite_sequence");
    } catch {}
  });
  await s.deleteAll();
}

// ---------- A checksum of the data ----------
//
// Counts (rows, bytes) don't see a value changed to one of the same length;
// a checksum per table and of the keys does. Paged (the cursor carries the
// running sums), so a large object takes several calls. Two 32-bit FNV-1a
// lanes over each value's type and content, in rowid (or primary key)
// order: the same on both sides, as the rowids are.

export interface ChecksumCursor {
  t: number;
  /** rowid of the last row summed, or the rows done (WITHOUT ROWID) */
  after: number | null;
  kv: string | null;
  sums: Record<string, string>;
  lanes: [number, number];
}

const FNV = 0x01000193;
function feed(lanes: [number, number], text: string): void {
  let [a, b] = lanes;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, FNV) >>> 0;
    b = Math.imul(b ^ ((c * 31 + i) & 0xffff), FNV) >>> 0;
  }
  lanes[0] = a;
  lanes[1] = b;
}
function cell(v: unknown): string {
  if (v === null || v === undefined) return "\u0000N";
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
    const u = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    let t = "\u0000B" + u.length + ":";
    for (let i = 0; i < u.length; i++) t += String.fromCharCode(u[i]);
    return t;
  }
  if (typeof v === "string") return "\u0000S" + v.length + ":" + v;
  if (v instanceof Date) return "\u0000D" + v.getTime();
  if (v instanceof Map) return "\u0000M" + [...v].map(([k, x]) => cell(k) + cell(x)).join("");
  if (v instanceof Set) return "\u0000E" + [...v].map(cell).join("");
  if (Array.isArray(v)) return "\u0000A" + v.length + ":" + v.map(cell).join("");
  if (typeof v === "object") return "\u0000O" + Object.keys(v as object).sort().map((k) => cell(k) + cell((v as any)[k])).join("");
  return "\u0000" + typeof v + String(v);
}
const START: [number, number] = [0x811c9dc5, 0x2c9277b5];

/** The next part of the checksum (null cursor: from the start); done:
 *  sums has a sum per table and "kv" for the keys. */
export async function storageChecksum(s: MoveStorage, cursor: ChecksumCursor | null, maxRows = 5000): Promise<{ cursor: ChecksumCursor | null; sums: Record<string, string> }> {
  const tables = objects(s.sql)
    .filter((o) => o.type === "table")
    .map((o) => ({ name: o.name, cols: columns(s.sql, o.name), rowid: !withoutRowid(o.sql) }))
    .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  const c: ChecksumCursor = cursor ? JSON.parse(JSON.stringify(cursor)) : { t: 0, after: null, kv: null, sums: {}, lanes: [...START] };
  let left = maxRows;
  while (left > 0 && c.t < tables.length) {
    const t = tables[c.t];
    const cols = t.cols.map(q).join(", ") || "*";
    const n = Math.min(left, 500);
    const list = t.rowid
      ? s.sql.exec(`SELECT rowid AS __move_rid, ${cols} FROM ${q(t.name)}${c.after === null ? "" : " WHERE rowid > ?"} ORDER BY rowid LIMIT ${n}`, ...(c.after === null ? [] : [c.after])).toArray()
      : s.sql.exec(`SELECT ${cols} FROM ${q(t.name)} ORDER BY ${t.cols.map((_, i) => i + 1).join(", ") || "1"} LIMIT ${n} OFFSET ${Number(c.after || 0)}`).toArray();
    for (const r of list) {
      let row = t.rowid ? cell(r.__move_rid) : "";
      for (const k of t.cols) row += cell(r[k]);
      feed(c.lanes, row);
      c.after = t.rowid ? Number(r.__move_rid) : Number(c.after || 0) + 1;
    }
    left -= list.length;
    if (list.length < n) {
      c.sums[t.name] = c.lanes.map((x) => x.toString(16).padStart(8, "0")).join("");
      c.lanes = [...START];
      c.t++;
      c.after = null;
    }
  }
  while (left > 0 && c.t >= tables.length) {
    const page = await s.list(c.kv === null ? { limit: 128 } : { startAfter: c.kv, limit: 128 });
    for (const [k, v] of page) {
      c.kv = k;
      if (!k.startsWith(REGION_MOVE_PREFIX)) feed(c.lanes, cell(k) + cell(v));
    }
    left -= page.size || 1;
    if (page.size < 128) {
      c.sums.kv = c.lanes.map((x) => x.toString(16).padStart(8, "0")).join("");
      return { cursor: null, sums: c.sums };
    }
  }
  return { cursor: c, sums: c.sums };
}

/** Two finished checksums: the tables (or "kv") that differ. */
export function checksumsDiffer(a: Record<string, string>, b: Record<string, string>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
}
