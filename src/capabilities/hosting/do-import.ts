// importAppData from "durable-object": an old Cloudflare Worker's Durable
// Objects copied into the app's objects of the same binding, object by
// object, by name. The old worker runs the move kit (the npm package
// firmkit-move, packages/firmkit-move; its version: move-kit.ts): its
// /__firmkit/export route reads each object's storage from inside the
// object, in the format of a move between companies, and the pages go into
// the new object with the wrapper's MOVE_IMPORT_OP phases (begin empties
// it, tables, rows, kv, finish: indexes, views, triggers, sqlite_sequence
// and the counts). This file is the driver; apps.ts gives it the two ends
// (the old worker, the new object) and the limits.
//
// Per object: a digest first (the kit's, of everything; taken before the
// export, so a change during the copy shows up later), then the export
// pages, then finish (counts checked against the export's, the object's
// alarm set, its facet restarted so its constructor sees the data). With
// onlyChanged, an object whose digest equals the one of its last import is
// skipped: the final delta during the write freeze. State between calls
// (the object in progress, the digests of the last imports) is in the
// company DO's app_do_import table, per app incarnation; the tool's cursor
// is the index in the caller's list and a run id.
//
// Names: the app here reaches an object by env.NAME.idFromName(name), which
// is the name itself, or for any other text "n-" and a hash
// (app-runtime.ts __objectName, objectNameOf below). An object the old
// worker reached by id (idFromString) has no name Cloudflare tells: the kit
// reports ctx.id.name or what the founder's nameOf gives, else the object
// is imported under its 64-hex id, which is what idFromString(id) reaches
// here (the app stored those ids, so they keep working). Cloudflare never
// tells an object its name: importAppData's names (kit 1.5, idsOfNames)
// asks the old worker which ids those names make, and an id among them is
// imported under its name.
//
// Full-text tables (fts5, kit 1.5): exported by their rows like a table,
// their shadow tables left out; made here with the same statement (the
// wrapper's __createOne allows exactly the shadow tables and fts5's own
// first rows), the rows inserted index them again.
//
// What the old worker sends is checked before it is written, as another
// party's input (the exportUrl and the kit's answers can be anyone's):
// tables and other schema objects only one CREATE statement of their own
// kind (no AS SELECT, no second statement after a comment or a trigger's
// END), never a name of the platform's (sqlite_, _cf_, _openpolsia_); the
// wrapper then runs each and refuses one that writes rows or makes more
// than itself (app-runtime.ts __createOne); rows only into the tables of
// that export. The object's real size (DB_BYTES_HEADER) is checked after
// every phase against the object's and the company's limits, never the
// sizes the old worker declares: over them, the object is emptied again.
//
// Whole numbers of 2^53 and more (kit 1.6): JavaScript rounds them, so they
// come as text ({"$i": "9007199254740993"}) where the app's runtime takes
// them so (exact), and the kit refuses them where it doesn't, with the
// schema. A kit before 1.6 sends them rounded: its pages are read once
// before the object here is emptied, and one with such a number fails it.
// After the last page the sum of the ones that came is compared with the
// object's own (the counts' ints).
//
// What came in is removed again (over a limit, or when those sums differ)
// only when the app hasn't written to the object since the import began.
//
// Data here is never replaced unasked (the wrapper's begin with guard): an
// object with data that didn't come from an import, or that the app wrote
// to since its import (IMPORT_MARK_TABLE), or an empty export over an
// object with data, fails unless replace: true; what an import emptied is
// listed (wiped) for the activity.
import { cfJson, CF_API, ImportError, HEX32 } from "./app-import";
import { isOpenPolsiaHost } from "../../platform/hosts";
import { FTS5_TABLE } from "./runtime-api";
import { MOVE_KIT_COPY, MOVE_KIT_D1_MINOR, MOVE_KIT_EXACT_MINOR, MOVE_KIT_INSTALL, MOVE_KIT_MAJOR, MOVE_KIT_V15_MINOR, MOVE_KIT_VERSION_HEADER, moveKitVersionError } from "./move-kit";

export const DO_IMPORT_LIMITS = {
  /** Objects named in one list (objects or ids) */
  listObjects: 200,
  /** Indexes, views and triggers of one object */
  schemaObjects: 200,
  /** Bytes of one export page (the kit caps at 8 MB) */
  pageBytes: 2_000_000,
  /** Bytes of one digest step */
  digestBytes: 8_000_000,
  /** An answer of the old worker */
  responseBytes: 12 * 1024 * 1024,
  /** One request to the old worker */
  fetchMs: 30_000,
  /** One importAppData call, then a cursor */
  callMs: 20_000,
  /** Object ids per page of Cloudflare's listing */
  listPage: 200,
  /** Names resolved to ids in one request to the old worker (the kit's own most) */
  namesPerCall: 5000,
  /** One object's saved state (app_do_import.state) */
  stateBytes: 64 * 1024
};

/** A name as the app's env.X.idFromName(name) makes it (app-runtime.ts
 *  __objectName: keep the two the same). */
export function objectNameOf(n: string): string {
  const s = String(n);
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s)) return s;
  const h = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed,
      h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
  };
  return "n-" + h(1) + h(2);
}

/** The old worker's base address: https, a host name (no IP, no
 *  credentials); its path kept (a worker on a route under a path). */
export function exportBaseError(raw: string): { base: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(String(raw || ""));
  } catch {
    return { error: 'exportUrl is the old worker\'s address, e.g. "https://my-worker.me.workers.dev".' };
  }
  if (u.protocol !== "https:") return { error: "exportUrl must be https." };
  if (u.username || u.password) return { error: "exportUrl can't hold a user or password: the token goes in the secret." };
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    return { error: "exportUrl must be the old worker's public host name (workers.dev or its own domain)." };
  }
  // Never the platform itself or a company's app here
  if (isOpenPolsiaHost(host)) return { error: "exportUrl is the old worker's own address, not one of this platform's hosts." };
  const path = u.pathname.replace(/\/+$/, "").replace(/\/__firmkit\/export$/, "");
  return { base: `https://${host}${u.port ? `:${u.port}` : ""}${path}` };
}

/** A reference to one object of the old worker: by name or by id. */
export type ObjectRef = { name: string } | { id: string };
export const refKey = (r: ObjectRef) => ("name" in r ? `n:${r.name}` : `i:${r.id}`);

/** Names checked (importAppData's names: idFromName's names of objects
 *  listed by id), deduplicated, or why not */
export function checkNames(names: unknown, max: number): string[] | { error: string } {
  if (!Array.isArray(names)) return { error: "names is a list of the names the old code gives idFromName." };
  if (names.some((n) => typeof n !== "string" || !n || n.length > 512)) return { error: "Each name is a non-empty string of at most 512 characters." };
  const out = [...new Set(names as string[])];
  if (out.length > max) return { error: `At most ${max.toLocaleString("en-US")} names.` };
  return out;
}

/** The ids the old worker's idFromName gives these names (kit 1.5, export
 *  op "ids"; nothing is reached or made there): id -> name. Cloudflare
 *  never tells an object its name, so without this an object listed by id
 *  is imported under its id, where idFromName(name) here doesn't find it. */
export async function idsOfNames(remote: (body: Record<string, unknown>) => Promise<any>, names: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < names.length; i += DO_IMPORT_LIMITS.namesPerCall) {
    let a: any;
    try {
      a = await remote({ op: "ids", names: names.slice(i, i + DO_IMPORT_LIMITS.namesPerCall) });
    } catch (e) {
      // A kit before 1.5 forwards op "ids" as an export without name or id
      if (e instanceof ImportError && /Give name or id/.test(e.message)) a = null;
      else throw e;
    }
    if (!a || a.ok !== true || !Array.isArray(a.ids)) throw new ImportError(`names need firmkit-move ${MOVE_KIT_MAJOR}.${MOVE_KIT_V15_MINOR} or later on the old worker (${MOVE_KIT_INSTALL}@latest, or ${MOVE_KIT_COPY}), deployed.${a?.error ? ` It answered: ${String(a.error).slice(0, 200)}` : ""}`);
    for (const x of a.ids) if (Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "string" && /^[0-9a-f]{64}$/.test(x[1])) out.set(x[1], x[0]);
  }
  return out;
}

/** An id ref whose id is one of the names' becomes that name's ref */
export const withNames = (refs: ObjectRef[], named: Map<string, string>): ObjectRef[] => refs.map((r) => ("id" in r && named.has(r.id) ? { name: named.get(r.id)! } : r));

/** The refs of a call: names (objects) or ids, checked. */
export function objectRefs(objects: unknown, ids: unknown): ObjectRef[] | { error: string } {
  const has = (x: unknown) => Array.isArray(x) && x.length > 0;
  if (has(objects) && has(ids)) return { error: "Give objects (names) or ids, not both in one call." };
  if (!has(objects) && !has(ids)) return { error: 'Give the objects to import: objects (the names the old worker passes to idFromName, e.g. ["lobby"]) or ids (64-hex ids; list them with "list": true).' };
  const list = (has(objects) ? objects : ids) as unknown[];
  if (list.length > DO_IMPORT_LIMITS.listObjects) return { error: `At most ${DO_IMPORT_LIMITS.listObjects} objects per list: split it (each list runs to the end with its cursor).` };
  const out: ObjectRef[] = [];
  const seen = new Set<string>();
  for (const x of list) {
    if (typeof x !== "string" || !x) return { error: "Each object is a non-empty string." };
    if (has(ids) && !/^[0-9a-f]{64}$/.test(x)) return { error: `${JSON.stringify(x).slice(0, 80)} isn't a Durable Object id (64 hex characters).` };
    if (x.length > 512) return { error: "An object's name is at most 512 characters." };
    const r: ObjectRef = has(ids) ? { id: x } : { name: x };
    if (seen.has(refKey(r))) continue;
    seen.add(refKey(r));
    out.push(r);
  }
  return out;
}

// ---------- What the old worker sends, checked ----------

const RESERVED = /^(sqlite_|_cf_|_openpolsia_)/i;
const KINDS: Record<string, RegExp> = {
  table: /^\s*CREATE\s+TABLE\s/i,
  index: /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s/i,
  view: /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?VIEW\s/i,
  trigger: /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\s/i
};

/** A full-text table (kit 1.5): copied by its rows into a table made with
 *  the same statement, which indexes them again (its shadow tables stay
 *  behind there and are made here; workerd refuses writes to them). The
 *  same pattern the wrapper's moves and restore points use (runtime-api.ts). */
export { FTS5_TABLE };

export interface ExportSchema {
  /** unsummed: the columns whose whole numbers the counts' ints leave out (UNSUMMED) */
  tables: { name: string; sql: string; cols: string[]; unsummed: number[]; rowid: boolean; rows: number; bytes: number }[];
  others: { type: string; name: string; sql: string }[];
  /** (seq as text from 2^53 on) */
  seq: { name: string; seq: number | string }[];
}

/** The first export page's schema, or why it can't be written. */
export function checkSchema(s: any): ExportSchema | { error: string } {
  if (!s || typeof s !== "object" || !Array.isArray(s.tables) || !Array.isArray(s.others)) return { error: "the old worker's answer has no schema (is it the move kit's?)." };
  if (s.others.length > DO_IMPORT_LIMITS.schemaObjects) return { error: `it has ${s.others.length} indexes, views and triggers, more than ${DO_IMPORT_LIMITS.schemaObjects}.` };
  const names = new Set<string>();
  const sqlOk = (sql: unknown, kind: string) => typeof sql === "string" && sql.length <= 100_000 && KINDS[kind]?.test(sql) && !/_openpolsia_|\b_cf_/i.test(sql);
  for (const t of s.tables) {
    if (!t || typeof t.name !== "string" || !t.name || RESERVED.test(t.name)) return { error: `a table name the platform keeps: ${JSON.stringify(t?.name).slice(0, 60)}.` };
    const fts = typeof t.sql === "string" && FTS5_TABLE.test(t.sql);
    if (!(fts || sqlOk(t.sql, "table")) || t.sql.length > 100_000 || /_openpolsia_|\b_cf_/i.test(t.sql) || hasStatementBreak(t.sql) || /\bAS\s*\(?\s*(SELECT|WITH|VALUES)\b/i.test(sqlCode(t.sql))) return { error: `the table ${JSON.stringify(t.name).slice(0, 60)} isn't one CREATE TABLE statement with its columns.` };
    if (!Array.isArray(t.cols) || !t.cols.every((c: unknown) => typeof c === "string")) return { error: `the table ${JSON.stringify(t.name).slice(0, 60)} has no column list.` };
    names.add(t.name);
  }
  for (const o of s.others) {
    if (!o || typeof o.name !== "string" || RESERVED.test(o.name) || !KINDS[o.type] || o.type === "table") return { error: `a schema object the import can't make: ${JSON.stringify(o?.name).slice(0, 60)}.` };
    if (!sqlOk(o.sql, o.type) || (o.type === "trigger" ? !triggerEndsAtEnd(o.sql) : hasStatementBreak(o.sql))) return { error: `the ${o.type} ${JSON.stringify(o.name).slice(0, 60)} isn't one CREATE ${o.type.toUpperCase()} statement.` };
  }
  const seq = Array.isArray(s.seq) ? s.seq.filter((x: any) => x && names.has(x.name) && Number.isFinite(Number(x.seq))).map((x: any) => ({ name: String(x.name), seq: typeof x.seq === "string" && LARGE.test(x.seq) ? x.seq : Number(x.seq) })) : [];
  return {
    // rows and bytes as declared: a hint, never trusted (sizes are measured here)
    tables: s.tables.map((t: any) => ({ name: t.name, sql: t.sql, cols: t.cols, unsummed: t.cols.flatMap((_: string, i: number) => (unsummed(t.types?.[i]) ? [i] : [])), rowid: t.rowid !== false, rows: Math.max(0, Number(t.rows) || 0), bytes: Math.max(0, Number(t.bytes) || 0) })),
    others: s.others.map((o: any) => ({ type: o.type, name: o.name, sql: o.sql })),
    seq
  };
}

/** A statement's code: strings and quoted names as "_" (same length),
 *  comments (-- and slash-star ones) as spaces, as SQLite reads them. */
export function sqlCode(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (sql[j] === close) {
          // '' inside a string is a quote, not its end
          if (close !== "]" && sql[j + 1] === close) {
            j++;
            continue;
          }
          break;
        }
      }
      out += "_".repeat(Math.min(j, sql.length - 1) - i + 1);
      i = j;
    } else if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      const end = nl < 0 ? sql.length : nl;
      out += " ".repeat(end - i);
      i = end - 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close < 0 ? sql.length : close + 2;
      out += " ".repeat(end - i);
      i = end - 1;
    } else out += c;
  }
  return out;
}

/** A ";" in the code (a second statement), trailing ones aside. */
function hasStatementBreak(sql: string): boolean {
  return sqlCode(sql).replace(/[;\s]+$/, "").includes(";");
}

/** A trigger: nothing after the END that closes its BEGIN (CASE ... END
 *  inside counted), trailing ";" aside. */
function triggerEndsAtEnd(sql: string): boolean {
  const code = sqlCode(sql).replace(/[;\s]+$/, "");
  const begin = /\bBEGIN\b/i.exec(code);
  if (!begin) return false;
  const words = /\b(CASE|END)\b/gi;
  words.lastIndex = begin.index + begin[0].length;
  let depth = 0;
  for (let m = words.exec(code); m; m = words.exec(code)) {
    if (m[1].toUpperCase() === "CASE") depth++;
    else if (depth > 0) depth--;
    else return code.slice(m.index + 3).trim() === "";
  }
  return false;
}

/** A whole number as text, as the kit gives one of 2^53 or more */
const LARGE = /^-?\d{1,19}$/;
/** Column types whose whole numbers the runtime's sum leaves out
 *  (app-runtime.ts __intSum) although SQLite stores them as they are: by
 *  its rules "BLOB REAL" has no type at all. (The other types it leaves out
 *  can't hold a whole number.) */
const unsummed = (type: unknown) => typeof type === "string" && !/INT|CHAR|CLOB|TEXT/i.test(type) && /BLOB/i.test(type) && /REAL|FLOA|DOUB/i.test(type);
/** A number JavaScript may have rounded */
const rounded = (v: unknown) => typeof v === "number" && Math.abs(v) >= 2 ** 53;
/** Why a page (or the schema's seq) of a kit before 1.6 (its answers don't
 *  say exact) can't go in, or null. (A real number that large looks the same.) */
function roundedError(table: string | undefined): string | null {
  return table === undefined
    ? null
    : `the table ${JSON.stringify(table).slice(0, 60)} has numbers of 2^53 (9007199254740992) or more, and the old worker's kit is older than ${MOVE_KIT_MAJOR}.${MOVE_KIT_EXACT_MINOR}, which rounds whole numbers that large. Put ${MOVE_KIT_MAJOR}.${MOVE_KIT_EXACT_MINOR} or later there (${MOVE_KIT_INSTALL}@latest, or ${MOVE_KIT_COPY}), deploy it, and import again.`;
}
function roundedIn(answer: any): string | null {
  if (answer.exact === true || !Array.isArray(answer.rows)) return null;
  return roundedError(answer.rows.find((p: any) => Array.isArray(p?.rows) && p.rows.some((r: unknown) => Array.isArray(r) && r.some(rounded)))?.table);
}
/** Per table, the sum over the page's large whole numbers, as the counts
 *  make it here (app-runtime.ts __intSum) */
function addLarge(ints: Record<string, number>, pages: { table: string; rowid: boolean; rows: unknown[][] }[], skip: Record<string, number[]> = {}): Record<string, number> {
  const out = { ...ints };
  for (const p of pages) {
    const left = new Set((Object.hasOwn(skip, p.table) ? skip[p.table] : []).map((i) => i + (p.rowid ? 1 : 0)));
    for (const row of p.rows)
      for (const [i, v] of row.entries()) {
        const text = (v as { $i?: unknown } | null)?.$i;
        if (typeof text !== "string") continue;
        if (!LARGE.test(text)) throw new Error(`the table ${JSON.stringify(p.table).slice(0, 60)} has a whole number that isn't one: ${JSON.stringify(text).slice(0, 40)}.`);
        const m = BigInt(text) % 1000003n;
        if (!left.has(i)) out[p.table] = (out[p.table] || 0) + Number((m * m) % 1000003n);
      }
  }
  return out;
}

/** A page of rows: only into the export's own tables, with their columns. */
function checkRows(rows: unknown, tables: Map<string, string[]>): { table: string; cols: string[]; rowid: boolean; rows: unknown[][] }[] | { error: string } {
  if (rows === undefined || rows === null) return [];
  if (!Array.isArray(rows)) return { error: "rows isn't a list." };
  for (const p of rows as any[]) {
    const cols = p && tables.get(p.table);
    if (!cols) return { error: `rows for a table that isn't in the export: ${JSON.stringify(p?.table).slice(0, 60)}.` };
    if (!Array.isArray(p.cols) || p.cols.length !== cols.length || p.cols.some((c: unknown, i: number) => c !== cols[i])) return { error: `rows of ${JSON.stringify(p.table).slice(0, 60)} with other columns than its schema.` };
    if (!Array.isArray(p.rows)) return { error: "a page's rows aren't a list." };
  }
  return rows as any;
}

// ---------- The driver ----------

/** One object's state between calls (app_do_import.state). */
export interface ObjectState {
  run: string;
  /** digest: the old object's digest; export: its pages (ec undefined: the
   *  first page, the object here not emptied yet); verify: in, its digest
   *  taken again; done; failed */
  phase: "digest" | "export" | "verify" | "done" | "failed";
  /** The name here (known after the first answer) */
  target?: string;
  dc?: unknown;
  digest?: string;
  ec?: unknown;
  vc?: unknown;
  others?: ExportSchema["others"];
  /** How many of others are made here (each its own call: an index over
   *  many rows takes seconds) */
  od?: number;
  seq?: ExportSchema["seq"];
  tables?: [string, string[]][];
  expected?: Record<string, number>;
  /** Per table that has any: the sum of the large whole numbers that came (addLarge) */
  ints?: Record<string, number>;
  /** Per table that has any: the columns left out of that sum */
  unsummed?: Record<string, number[]>;
  /** A kit before 1.6: how far its pages are read for rounded numbers
   *  (before the object here is emptied); true: all, and there was none */
  look?: unknown;
  /** Not compared (the app wrote meanwhile): its digest isn't kept */
  unsure?: boolean;
  alarm?: number | null;
  rows?: number;
  keys?: number;
  note?: string;
  error?: string;
}

export interface DoImportPort {
  /** One request to the old worker's route (its JSON); throws ImportError */
  remote(body: Record<string, unknown>): Promise<any>;
  /** One MOVE_IMPORT_OP phase on the object named `target` here: its JSON,
   *  with the database's size after it (null: not told) */
  local(target: string, body: Record<string, unknown>): Promise<{ answer: any; bytes: number | null } | { error: string; kept?: boolean; written?: number }>;
  /** The object is in: its alarm set, its facet restarted */
  done(target: string, alarm: number | null): Promise<string | null>;
  /** Why the object here can't hold this many bytes (the company's total
   *  with the other objects), or null */
  room(target: string, bytes: number): string | null;
  /** The app's runtime takes whole numbers of 2^53 and more as text */
  exact: boolean;
  /** The most bytes one object may hold here */
  objectMax: number;
  state(ref: ObjectRef): { state: ObjectState | null; lastDigest: string | null; lastTarget: string | null };
  /** Saved for the next call; throws when the state is too large */
  save(ref: ObjectRef, s: ObjectState): void;
  /** The object here was never served before (no record of it): what its
   *  constructor makes on this import's first request goes unasked */
  fresh?(target: string): boolean;
  /** Rows and keys written, by the database's own count (the app's usage) */
  wrote(n: number): void;
  now?: () => number;
}

export interface DoImportResult {
  imported: { object: string; as: string; rows: number; keys: number; note?: string }[];
  unchanged: string[];
  failed: { object: string; error: string }[];
  /** Objects here whose data an import emptied (replaced) in this call */
  wiped: string[];
  /** The object in progress when the call's time ran out */
  inProgress?: { object: string; rows: number; keys: number };
  /** The old worker as a whole failed (unreachable, the token): the call
   *  stopped; the cursor goes on where it stopped */
  error?: string;
  cursor: string | null;
}

const label = (r: ObjectRef) => ("name" in r ? r.name : r.id);

/** The state as saved, or why it is too large to keep. */
export function stateError(s: ObjectState): string | null {
  const n = JSON.stringify(s).length;
  return n > DO_IMPORT_LIMITS.stateBytes ? `its import state (the old worker's schema and cursor) is ${Math.ceil(n / 1024)} KB, more than the ${DO_IMPORT_LIMITS.stateBytes / 1024} KB kept between calls.` : null;
}

/** One call: from the cursor's object on, until the list ends or the call's
 *  time is up. An error of the old worker as a whole (unreachable, the
 *  token) stops the call with a cursor to go on from (the object in
 *  progress keeps its place); an object's own error fails that object. */
export async function importObjects(o: { refs: ObjectRef[]; cursor?: string; onlyChanged: boolean; replace?: boolean; port: DoImportPort; newRun: () => string }): Promise<DoImportResult> {
  const now = o.port.now || Date.now;
  const started = now();
  let start = 0;
  let run: string;
  if (o.cursor) {
    const m = /^(\d+)\.([A-Za-z0-9]{6,32})$/.exec(o.cursor);
    if (!m || Number(m[1]) > o.refs.length) throw new ImportError("cursor isn't one this tool gave (pass the same list again with it).");
    start = Number(m[1]);
    run = m[2];
  } else run = o.newRun();
  const out: DoImportResult = { imported: [], unchanged: [], failed: [], wiped: [], cursor: null };
  // Each call gets at least one request to the old worker done (progress)
  let steps = 0;
  const port: DoImportPort = { ...o.port, remote: (b) => (steps++, o.port.remote(b)) };
  const late = () => steps > 0 && now() - started >= DO_IMPORT_LIMITS.callMs;
  for (let i = start; i < o.refs.length; i++) {
    const ref = o.refs[i];
    let r: OneResult;
    try {
      r = await importOne(ref, run, { onlyChanged: o.onlyChanged, replace: !!o.replace, wiped: () => out.wiped.push(label(ref)) }, port, late);
    } catch (e) {
      if (!(e instanceof ImportError)) throw e;
      out.error = e.message;
      out.cursor = `${i}.${run}`;
      return out;
    }
    if (r.kind === "imported") out.imported.push({ object: label(ref), as: r.target, rows: r.rows, keys: r.keys, ...(r.note ? { note: r.note } : {}) });
    else if (r.kind === "unchanged") out.unchanged.push(label(ref));
    else if (r.kind === "failed") out.failed.push({ object: label(ref), error: r.error });
    else {
      out.inProgress = { object: label(ref), rows: r.rows, keys: r.keys };
      out.cursor = `${i}.${run}`;
      return out;
    }
    if (i + 1 < o.refs.length && late()) {
      out.cursor = `${i + 1}.${run}`;
      return out;
    }
  }
  return out;
}

type OneResult =
  | { kind: "imported"; target: string; rows: number; keys: number; note?: string }
  | { kind: "unchanged" }
  | { kind: "failed"; error: string }
  | { kind: "paused"; rows: number; keys: number };

async function importOne(ref: ObjectRef, run: string, o: { onlyChanged: boolean; replace: boolean; wiped: () => void }, port: DoImportPort, late: () => boolean): Promise<OneResult> {
  const have = port.state(ref);
  const resumes = have.state && have.state.run === run && ["digest", "export", "verify"].includes(have.state.phase);
  let s: ObjectState = resumes ? have.state! : { run, phase: "digest" };
  const fail = (error: string): OneResult => {
    port.save(ref, { run, phase: "failed", target: s.target, error: error.slice(0, 500) });
    return { kind: "failed", error };
  };
  const save = () => {
    const why = stateError(s);
    if (why) throw new Error(why);
    port.save(ref, s);
  };
  const ask = async (body: Record<string, unknown>) => {
    const a = await port.remote({ ...("name" in ref ? { name: ref.name } : { id: ref.id }), ...body });
    if (!a || typeof a !== "object") throw new ImportError("The old worker's answer isn't the move kit's (JSON with ok).");
    return a;
  };
  /** The digest of the old object, in steps (the cursor in s[key]): the
   *  digest, or paused, or an error */
  const digest = async (key: "dc" | "vc"): Promise<{ digest: string; name: string | null } | { paused: true } | { error: string }> => {
    for (;;) {
      if (late()) return { paused: true };
      const a = await ask({ op: "digest", cursor: s[key] ?? null, maxBytes: DO_IMPORT_LIMITS.digestBytes });
      if (a.ok !== true) return { error: String(a.error || "the old object refused the digest").slice(0, 400) };
      if (typeof a.digest === "string") {
        s[key] = undefined;
        return { digest: a.digest, name: typeof a.name === "string" && a.name ? a.name : null };
      }
      if (!a.cursor) return { error: "the old object's digest answer has no digest and no cursor." };
      s[key] = a.cursor;
      save();
    }
  };
  try {
    // The digest, before anything is read for the copy
    if (s.phase === "digest") {
      const d = await digest("dc");
      if ("paused" in d) {
        save();
        return { kind: "paused", rows: 0, keys: 0 };
      }
      if ("error" in d) return fail(d.error);
      s.target = "name" in ref ? objectNameOf(ref.name) : d.name ? objectNameOf(d.name) : ref.id;
      s.digest = d.digest;
      if (o.onlyChanged && have.lastDigest === d.digest && have.lastTarget === s.target) {
        port.save(ref, { run, phase: "done", target: s.target, digest: d.digest });
        return { kind: "unchanged" };
      }
      s.phase = "export";
      s.ec = undefined;
    }
    const target = s.target!;
    /** What came in removed again, unless the app wrote to the object since
     *  this import's begin (asked and emptied in one go there: kept) */
    const undo = async (): Promise<{ kept: boolean; text: string }> => {
      const r = await port.local(target, { phase: "begin", guard: true, replace: false, run }).catch((e) => ({ error: String((e as Error)?.message || e) }));
      if (!("error" in r)) return { kept: false, text: "what came in was removed again." };
      if ("kept" in r && r.kept) return { kept: true, text: "the app here wrote to it meanwhile, so nothing was removed: what came in and what the app wrote are both there." };
      return { kept: false, text: `what came in couldn't be removed (${r.error.slice(0, 160)}): it may still be there, unfinished.` };
    };
    /** The object's real size after a phase, against the limits: over
     *  them, the object is emptied again and fails */
    const local = async (body: Record<string, unknown>): Promise<{ answer: any } | { error: string; kept?: boolean }> => {
      const r = await port.local(target, body);
      // The rows it wrote (the app's usage), also when it failed, as far as
      // it answered
      port.wrote(Math.max(0, Number(("error" in r ? r : r.answer)?.written) || 0));
      if ("error" in r) return r;
      const why =
        r.bytes === null
          ? "its size here couldn't be read"
          : r.bytes > port.objectMax
            ? `it grew to ${mb(r.bytes)} here, more than an object may hold (${mb(port.objectMax)})`
            : port.room(target, r.bytes);
      if (!why) return r;
      return { error: `${why}: ${(await undo()).text}` };
    };
    if (s.phase === "export" && s.ec === undefined) {
      // The first page: the schema; the new object emptied and its tables made
      const a = await ask({ op: "export", cursor: null, maxBytes: DO_IMPORT_LIMITS.pageBytes, exact: port.exact });
      if (a.ok !== true) return fail(String(a.error || "the old object refused the export").slice(0, 400));
      const schema = checkSchema(a.schema);
      if ("error" in schema) return fail(schema.error);
      const seqRounded = a.exact === true ? null : roundedError(schema.seq.find((x) => rounded(x.seq))?.name);
      if (seqRounded) return fail(seqRounded);
      // Declared sizes only refuse early; the real ones are measured
      const declared = schema.tables.reduce((n, t) => n + t.bytes, 0);
      if (declared > port.objectMax) return fail(`it holds ${mb(declared)} of table data, more than an object may hold here (${mb(port.objectMax)}).`);
      const room = port.room(target, declared);
      if (room) return fail(room);
      // A kit before 1.6: its pages, for a number it rounded, before
      // anything here is emptied
      while (a.exact !== true && s.look !== true) {
        const cursor = s.look ?? a.cursor;
        if (cursor) {
          const p = await ask({ op: "export", cursor, maxBytes: DO_IMPORT_LIMITS.pageBytes });
          if (p.ok !== true) return fail(String(p.error || "the old object refused the export").slice(0, 400));
          const wrong = roundedIn(p);
          if (wrong) return fail(`${wrong} Nothing here was changed.`);
          // (The keys come after all the rows)
          s.look = (Array.isArray(p.kv) && p.kv.length ? null : p.cursor) || true;
        } else s.look = true;
        if (late()) {
          save();
          return { kind: "paused", rows: 0, keys: 0 };
        }
      }
      s.others = schema.others;
      s.seq = schema.seq;
      s.tables = schema.tables.map((t) => [t.name, t.cols]);
      s.expected = Object.fromEntries(schema.tables.map((t) => [t.name, t.rows]));
      s.alarm = typeof a.alarm === "number" && Number.isFinite(a.alarm) ? a.alarm : null;
      s.ints = {};
      s.unsummed = Object.fromEntries(schema.tables.filter((t) => t.unsummed.length).map((t) => [t.name, t.unsummed]));
      s.rows = 0;
      s.keys = 0;
      // Saved before the object here is emptied: the last import's digest
      // goes (onlyChanged won't skip an object left half-copied)
      save();
      // Nothing at all there (no table, no key): a name the old worker never had?
      const emptySource = schema.tables.length === 0 && a.hasKeys === false;
      // Looked up right before the object's first request here (which
      // starts it, its constructor first); the wrapper also checks that the
      // instance served nothing else meanwhile
      const fresh = port.fresh ? port.fresh(target) : false;
      const b = await local({ phase: "begin", guard: true, replace: o.replace, emptySource, run, fresh });
      if ("error" in b) return fail(b.error);
      if (b.answer?.had) o.wiped();
      const t = await local({ phase: "tables", tables: schema.tables.map((x) => ({ name: x.name, sql: x.sql })) });
      if ("error" in t) return fail(t.error);
      s.ec = a.cursor ?? null;
      save();
    }
    const tables = new Map(s.tables || []);
    // The pages
    while (s.phase === "export" && s.ec) {
      if (late()) {
        save();
        return { kind: "paused", rows: s.rows || 0, keys: s.keys || 0 };
      }
      const a = await ask({ op: "export", cursor: s.ec, maxBytes: DO_IMPORT_LIMITS.pageBytes, exact: port.exact });
      if (a.ok !== true) return fail(String(a.error || "the old object refused the export").slice(0, 400));
      const rows = checkRows(a.rows, tables);
      if ("error" in rows) return fail(rows.error);
      const wrong = roundedIn(a);
      if (wrong) return fail(`${wrong} It was written there while this import ran: the object here is emptied and only partly filled.`);
      const ints = addLarge(s.ints || {}, rows, s.unsummed);
      const kv = Array.isArray(a.kv) ? a.kv.filter((e: unknown) => Array.isArray(e) && typeof e[0] === "string") : [];
      if (rows.length) {
        const r = await local({ phase: "rows", rows });
        if ("error" in r) return fail(r.error);
        const n = Number(r.answer?.rows) || 0;
        s.rows = (s.rows || 0) + n;
        s.ints = ints;
      }
      if (kv.length) {
        const r = await local({ phase: "kv", kv });
        if ("error" in r) return fail(r.error);
        s.keys = (s.keys || 0) + kv.length;
      }
      s.ec = a.cursor ?? null;
      save();
    }
    if (s.phase === "export") {
      // Indexes, views and triggers, one per call: one index over 850,000
      // rows takes seconds, and three in one call ran the object out of
      // time (the import failed at its very end). Then sqlite_sequence and
      // the counts.
      const others = s.others || [];
      while ((s.od ?? 0) < others.length) {
        if (late()) {
          save();
          return { kind: "paused", rows: s.rows || 0, keys: s.keys || 0 };
        }
        const one = others[s.od ?? 0];
        const f = await local({ phase: "finish", others: [one], seq: [] });
        // Made by a call whose answer got lost (this step runs again after a restart)
        if ("error" in f && !/already exists/i.test(f.error)) return fail(f.error);
        s.od = (s.od ?? 0) + 1;
        save();
      }
      const f = await local({ phase: "finish", others: [], seq: s.seq || [] });
      if ("error" in f) return fail(f.error);
      const counts: Record<string, { rows: number; ints?: number }> = f.answer?.tables || {};
      // What came against what is here (a change there meanwhile doesn't matter)
      const changed = Object.keys(s.expected || {}).find((t) => (counts[t]?.ints ?? 0) !== (s.ints?.[t] ?? 0));
      if (changed !== undefined) {
        const table = JSON.stringify(changed).slice(0, 60);
        const { kept, text } = await undo();
        if (!kept) return fail(`the table ${table}: whole numbers of 2^53 or more aren't the same here as they came; ${text}`);
        s.unsure = true;
        s.note = `Rows changed while it was copied: the app here wrote to it too, so the whole numbers of 2^53 or more in ${table} couldn't be compared. What the app wrote is kept. To have them compared, import again with "replace": true, which removes what the app wrote here.`;
      }
      const differ = Object.entries(s.expected || {})
        .filter(([t, n]) => (counts[t]?.rows ?? -1) !== n)
        .map(([t, n]) => `${t}: ${counts[t]?.rows ?? 0} here, ${n} there at the start`);
      const why = await port.done(target, s.alarm ?? null);
      if (why) return fail(why);
      s.phase = "verify";
      s.vc = undefined;
      if (differ.length && !s.note) s.note = `Rows changed while it was copied (${differ.slice(0, 3).join("; ")}): import again with onlyChanged during the write freeze.`;
      s.others = undefined;
      s.od = undefined;
      s.seq = undefined;
      s.tables = undefined;
      s.expected = undefined;
      s.ints = undefined;
      s.unsummed = undefined;
      s.look = undefined;
      save();
    }
    // The digest again: kept for onlyChanged only when nothing changed
    // there during the copy (else the next onlyChanged copies it again)
    const d = await digest("vc");
    if ("paused" in d) {
      save();
      return { kind: "paused", rows: s.rows || 0, keys: s.keys || 0 };
    }
    const same = !("error" in d) && d.digest === s.digest && !s.unsure;
    const note = s.note || (same ? undefined : "It changed while it was copied: import again with onlyChanged during the write freeze.");
    port.save(ref, { run, phase: "done", target, digest: same ? s.digest : undefined, rows: s.rows, keys: s.keys });
    return { kind: "imported", target, rows: s.rows || 0, keys: s.keys || 0, ...(note ? { note } : {}) };
  } catch (e) {
    if (e instanceof ImportError) {
      try {
        save();
      } catch {}
      throw e;
    }
    return fail(String((e as Error)?.message || e).slice(0, 400));
  }
}

const mb = (n: number) => `${Math.round((n / 1048576) * 10) / 10} MB`;

// ---------- The old worker's route ----------

/** One request to the kit's export route (or its D1 route, path "d1":
 *  the same format, kit 1.3), its JSON (the old object's error stays in it
 *  as ok: false); the worker's own failures throw. */
export async function exportRequest(base: string, token: string, body: Record<string, unknown>, path: "export" | "d1" = "export"): Promise<any> {
  const url = `${base}/__firmkit/${path}`;
  const d1Kit = path === "d1" ? ` The D1 route needs firmkit-move ${MOVE_KIT_MAJOR}.${MOVE_KIT_D1_MINOR} or later there (${MOVE_KIT_INSTALL}@latest, or ${MOVE_KIT_COPY}), deployed.` : "";
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(DO_IMPORT_LIMITS.fetchMs)
    });
  } catch (e) {
    throw new ImportError(`The old worker didn't answer at ${url} (${String((e as Error)?.message || e).slice(0, 120)}).`);
  }
  if (res.status === 404) {
    res.body?.cancel().catch(() => {});
    throw new ImportError(
      `${url} answered 404: the move kit isn't deployed there, or its FIRMKIT_EXPORT_TOKEN isn't the one here (or it expired). Deploy the kit (importAppData {"from": "${path === "d1" ? "d1" : "durable-object"}"} without exportUrl shows how), set the same token on both sides, and call again.${d1Kit}`
    );
  }
  if (res.status >= 300 && res.status < 400) throw new ImportError(`${url} redirects (${res.status}): give exportUrl the worker's own address.`);
  const old = moveKitVersionError(res.headers.get(MOVE_KIT_VERSION_HEADER));
  if (old) {
    res.body?.cancel().catch(() => {});
    throw new ImportError(`${url}: ${old}`);
  }
  const text = await cappedText(res, DO_IMPORT_LIMITS.responseBytes);
  // One object's page too large (a huge value): that object fails, the run goes on
  if (text === null) return { ok: false, error: `the old worker's answer for it is larger than ${mb(DO_IMPORT_LIMITS.responseBytes)} (a value too large to copy?).` };
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (!j || typeof j !== "object") throw new ImportError(`${url} answered ${res.status} without the kit's JSON${res.status >= 500 ? " (the worker failed: wrangler tail shows why)" : ""}.${d1Kit}`);
  // 500 and 422: one object's own error (that object fails, the run goes on)
  if (res.status >= 400 && res.status !== 500 && res.status !== 422 && j.ok !== true) throw new ImportError(`The old worker: ${String(j.error || `HTTP ${res.status}`).slice(0, 300)}`);
  return j;
}

async function cappedText(res: Response, max: number): Promise<string | null> {
  const len = res.headers.get("content-length");
  if (len !== null && Number(len) > max) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    n += step.value.byteLength;
    if (n > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(step.value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

// ---------- Cloudflare's listing of a namespace's objects ----------

/** One page of the ids of a Durable Object namespace's objects with stored
 *  data (Cloudflare's API: "Workers Scripts Read"), found by the old
 *  worker's script name and the class. */
export async function listCloudflareObjects(o: { token: string; accountId: string; script: string; cls: string; cursor?: string; namespaceId?: string }): Promise<{ ids: string[]; empty: number; namespace: string; cursor: string | null; calls: number }> {
  if (!HEX32.test(o.accountId)) throw new ImportError("accountId is the Cloudflare account's id (32 hex characters, in the dashboard's URL or wrangler whoami).");
  const need = 'Workers Scripts (Account > Workers Scripts > Read; a token with only KV or R2 read gets "Authentication error")';
  // The namespace's id: given (found before), else looked up (pages of 1,000)
  let ns: { id: string } | undefined = o.namespaceId ? { id: o.namespaceId } : undefined;
  let calls = 1;
  for (let page = 1; page <= 10 && !ns; page++) {
    calls++;
    const j = await cfJson(`${CF_API}/accounts/${o.accountId}/workers/durable_objects/namespaces?per_page=1000&page=${page}`, o.token, {}, need);
    const list: any[] = Array.isArray(j.result) ? j.result : [];
    ns = list.find((n) => n && n.script === o.script && n.class === o.cls);
    if (list.length < 1000) break;
  }
  if (!ns) throw new ImportError(`Cloudflare has no Durable Object namespace of class ${o.cls} in the worker ${JSON.stringify(o.script).slice(0, 80)} (script is the old worker's name, as in its wrangler config).`);
  const j = await cfJson(
    `${CF_API}/accounts/${o.accountId}/workers/durable_objects/namespaces/${encodeURIComponent(ns.id)}/objects?limit=${DO_IMPORT_LIMITS.listPage}${o.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ""}`,
    o.token,
    {},
    need
  );
  const objs: any[] = Array.isArray(j.result) ? j.result : [];
  const ids = objs.filter((x) => x && typeof x.id === "string" && /^[0-9a-f]{64}$/.test(x.id) && x.hasStoredData !== false).map((x) => x.id as string);
  const next = j.result_info?.cursor;
  return { ids, empty: objs.length - ids.length, namespace: ns.id, cursor: typeof next === "string" && next && objs.length ? next : null, calls };
}
