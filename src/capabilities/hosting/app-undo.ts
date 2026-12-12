// The undo of an app script, by row: what a production run of runAppScript
// records inside the app's database, and how restoreAppDb puts it back. The
// code below runs in the app's sandbox (app-runtime.ts puts it next to
// SCRIPT_OPS_JS), so a change here needs a new runtime.
//
// Recording. In the script's own transaction, three triggers per table write
// each row the script is about to change into one log table: its key and, as
// it was, its stored columns (an insert: only its key). Cascades, upserts,
// the app's own triggers and REPLACE go through the same triggers. After the
// script, the rows that really changed are stored once more as the script
// left them, and the triggers are dropped. So a run costs about two rows
// written per changed row and one per trigger, whatever the database holds,
// and a run that fails or is stopped leaves nothing: it was one transaction.
// (Not TEMP triggers: Durable Objects don't allow them.)
//
// What the log can't hold gets a full copy of the tables instead (__backup,
// up to BACKUP_LIMITS.maxBytes), as every run had before: a script that
// changes the schema other than by adding a table, index, view or column,
// one that changes too many rows, REPLACE in an app with its own triggers
// (SQLite then deletes rows without telling), more than 96 columns. The
// switch can come halfway through: the copy is made of the tables as they
// were before the script, from the log. Too much data for a copy:
// NO_BACKUP, and nothing ran. A script sees none of this, except that
// total_changes() counts the log's rows.
//
// Undo. Only the script's own changes go back; what was saved after it
// stays. Per row, with B = before the script, A = after it, N = now:
//   - the script added it: removed when N = A, else it stays;
//   - the script deleted it: put back, unless its key is in use again;
//   - the script changed it: each column it changed goes back to B where
//     N = A still; a column changed again since keeps N, and so do the
//     columns the script never touched. Deleted since: it stays deleted.
// A row that can't go back (a UNIQUE value taken since, a parent row gone
// since) or that a newer row refers to stays as it is now. Tables, indexes,
// views and columns the script added are removed, with what was saved in
// them. The app's triggers and foreign key actions don't run meanwhile: the
// log has what they did. The answer counts both: back and left.
//
// In the app's database: one row in the list of restore points, whose
// "objects" name the log's tables (so any runtime can drop them) and a table
// that never exists (so a runtime from before this, r34, refuses to restore
// it rather than read it as a full copy).

/** The first runtime whose scripts record by row (an older one can't undo
 *  such a run) */
export const ROW_UNDO_RUNTIME = 35;

/** The part of the wrapper's source. `list`: the table of restore points;
 *  `prefix`: of the names of their tables. */
export const rowUndoSource = (list: string, prefix: string) => String.raw`const __UNDO_COLS = 96;
const __UNDO_TRIGGER = "_openpolsia_undo_";
/** REPLACE as a conflict rule (or statement), not the function */
const __REPLACES = /\breplace\b(?!\s*\()/i;
/** SQL without its comments, and with q for each string and quoted name */
function __bare(q) {
  return String(q || "").replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]/g, (m) => (m[0] === "-" || m[0] === "/" ? " " : " q "));
}
/** a AND b AND ..., nested as flat as it goes (SQLite's depth limit is 100) */
function __joined(list, op, empty) {
  if (list.length < 2) return list[0] || empty;
  const m = list.length >> 1;
  return "(" + __joined(list.slice(0, m), op) + op + __joined(list.slice(m), op) + ")";
}
/** The same value: type and bytes, whatever the column's collation */
function __same(a, b) { return "(typeof(" + a + ") = typeof(" + b + ") AND +" + a + " IS +" + b + " COLLATE BINARY)"; }
function __slots(n, alias) { return Array.from({ length: n }, (_, i) => (alias ? alias + "." : "") + "c" + i); }
/** How a table's rows are told apart: the rowid, or the primary key's values
 *  (WITHOUT ROWID). null: neither can be named. */
function __keyOf(sql, name) {
  const info = sql.exec("PRAGMA table_xinfo(" + __q(name) + ")").toArray();
  const names = info.map((c) => String(c.name).toLowerCase());
  const t = sql.exec("SELECT wr FROM pragma_table_list(?) WHERE schema = 'main'", name).toArray()[0];
  const cols = info.filter((c) => !(Number(c.hidden) >= 1)).map((c) => String(c.name));
  const defaults = {};
  for (const c of info) defaults[c.name] = c.dflt_value === null || c.dflt_value === undefined ? "NULL" : String(c.dflt_value).replace(/^"([\s\S]*)"$/, (m, v) => "'" + v.replace(/""/g, '"').replace(/'/g, "''") + "'");
  if (t && Number(t.wr)) return { rid: null, pk: info.filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk).map((c) => String(c.name)), cols, defaults };
  const rid = ["rowid", "_rowid_", "oid"].find((r) => !names.includes(r));
  return rid ? { rid, pk: [], cols, defaults } : null;
}
/** The key of the row an alias stands for, as one exact value */
function __keySql(key, of) {
  if (key.rid) return of(key.rid, true);
  return key.pk.map((p) => { const c = of(p); return "CASE typeof(" + c + ") WHEN 'text' THEN 't' || hex(" + c + ") WHEN 'blob' THEN 'b' || hex(" + c + ") ELSE quote(" + c + ") END"; }).join(" || ',' || ");
}
const __ofAlias = (a) => (c, raw) => a + "." + (raw ? c : __q(c));
function __sequences(sql) {
  try { return __exists(sql, "sqlite_sequence") ? sql.exec("SELECT name, seq FROM sqlite_sequence").toArray() : []; } catch (e) { return []; }
}
function __lastLogged(sql, u) { return Number(sql.exec("SELECT COALESCE(MAX(n), 0) AS n FROM " + __q(u.log)).toArray()[0].n); }

/** Before the script: record its changes by row, or copy the tables now when
 *  that can't work here. The state goes to __undoExec and __undoDone. */
function __undoStart(sql, b) {
  __pruneBackups(sql, b);
  const objs = __userObjects(sql);
  const u = { b, mode: "full", objs, seq: __sequences(sql), log: "${prefix}" + b.id + "_log", after: "${prefix}" + b.id + "_after", extra: 0, failed: null, full: null, points: [], tables: [], virtual: [], recursive: null, size: 0 };
  let why = b.rows ? "" : "full";
  const triggers = objs.filter((o) => o.type === "trigger");
  u.virtual = objs.filter((o) => o.type === "table" && __VTABLE.test(o.sql)).map((o) => o.name.toLowerCase());
  // Written by SQLite itself, so no trigger sees it: an index the app's own
  // triggers keep can't be recorded
  if (u.virtual.some((v) => /["'\x60\]]/.test(v) || triggers.some((t) => t.sql.toLowerCase().includes(v)))) why = why || "its triggers write to a virtual table (full-text search)";
  // An AFTER trigger that drops the row's other triggers could hide an insert
  if (triggers.some((t) => /^\s*create\s+trigger\s+(?:if\s+not\s+exists\s+)?\S+\s+after\b[\s\S]*\braise\s*\(\s*ignore\b/i.test(__bare(t.sql)))) why = why || "one of its triggers uses RAISE(IGNORE)";
  // REPLACE deletes the rows in its way without firing triggers, unless
  // recursive triggers are on; those would change what the app's own
  // triggers do, so with any of them a REPLACE needs the full copy: in a
  // statement (__undoLook), or in the app's tables and triggers themselves
  const rec = () => { try { return Number(sql.exec("PRAGMA recursive_triggers").toArray()[0].recursive_triggers); } catch (e) { return 0; } };
  u.replaceOk = rec() === 1;
  if (!u.replaceOk && triggers.length && objs.some((o) => __REPLACES.test(__bare(o.sql)))) why = why || "its tables or triggers use REPLACE";
  try { u.size = sql.databaseSize; } catch (e) {}
  if (b.dbLimit && b.rows && u.size + 2 * b.rows.maxBytes > b.dbLimit) why = why || "the database is almost full";
  if (why) {
    u.full = __backup(sql, b, { objs, seq: u.seq, why: why === "full" ? "" : why });
    u.points = __backupState(sql);
    return u;
  }
  u.points = __backupState(sql);
  const shadows = __shadows(sql);
  for (const o of objs) {
    if (o.type !== "table" || __VTABLE.test(o.sql) || shadows.has(o.name)) continue;
    const key = __keyOf(sql, o.name);
    const i = u.tables.length;
    // (For a full copy made halfway: the columns before the script)
    o.cols = key ? key.cols : __columns(sql, o.name);
    u.tables.push({ i, name: o.name, sql: o.sql, key, cols: key ? key.cols : [], ok: !!key && key.cols.length <= __UNDO_COLS });
  }
  u.width = Math.max(1, ...u.tables.filter((t) => t.ok).map((t) => t.cols.length));
  sql.exec("CREATE TABLE " + __q(u.log) + " (n INTEGER PRIMARY KEY, t, k, h, " + __slots(u.width).join(", ") + ")");
  const stop = (text) => "RAISE(ABORT, '" + ("NO_BACKUP: " + text).replace(/'/g, "''") + "')";
  const limit = "SELECT " + stop("it changes more than " + b.rows.maxRows + " rows") + " WHERE (SELECT MAX(n) FROM " + __q(u.log) + ") > " + b.rows.maxRows + ";";
  for (const t of u.tables) {
    const on = (x, when, body) => sql.exec("CREATE TRIGGER " + __q(__UNDO_TRIGGER + t.i + x) + " " + when + " ON " + __q(t.name) + " BEGIN " + body + " END");
    if (!t.ok) {
      const no = "SELECT " + stop("the table " + t.name.slice(0, 60) + (t.key ? " has more than " + __UNDO_COLS + " columns" : " names all of rowid, _rowid_ and oid as columns")) + ";";
      on("i", "BEFORE INSERT", no); on("u", "BEFORE UPDATE", no); on("d", "BEFORE DELETE", no);
      continue;
    }
    const k = (a) => __keySql(t.key, __ofAlias(a));
    const into = (slots) => "INSERT INTO " + __q(u.log) + " (t, k, h" + slots.map((c) => ", " + c).join("") + ") ";
    const image = (a) => t.cols.map((c) => ", " + a + "." + __q(c)).join("");
    const pkSlots = t.key.pk.map((p) => "c" + t.cols.indexOf(p));
    const pk = (a) => t.key.pk.map((p) => ", " + a + "." + __q(p)).join("");
    const old = into(__slots(t.cols.length)) + "VALUES (" + t.i + ", " + k("old") + ", 1" + image("old") + "); ";
    // A changed key: what the new key held before, or that it was free
    const moved = k("new") + " IS NOT " + k("old");
    const there = __q(t.name) + " AS x WHERE " + (t.key.rid ? "" : t.key.pk.map((p) => "x." + __q(p) + " = new." + __q(p) + " AND ").join("")) + k("x") + " = " + k("new");
    on("i", "AFTER INSERT", into(pkSlots) + "VALUES (" + t.i + ", " + k("new") + ", 0" + pk("new") + "); " + limit);
    on("d", "BEFORE DELETE", old + limit);
    on("u", "BEFORE UPDATE", old
      + into(__slots(t.cols.length)) + "SELECT " + t.i + ", " + k("x") + ", 1" + image("x") + " FROM " + there + " AND " + moved + "; "
      + into(pkSlots) + "SELECT " + t.i + ", " + k("new") + ", 0" + pk("new") + " WHERE " + moved + " AND NOT EXISTS (SELECT 1 FROM " + there + "); " + limit);
  }
  if (!u.replaceOk && !triggers.length) {
    sql.exec("PRAGMA recursive_triggers = ON");
    u.recursive = 0;
    u.replaceOk = rec() === 1;
  }
  u.mode = "rows";
  return u;
}
/** The app's setting back (also when the script failed) */
function __undoEnd(sql, u) {
  if (u && u.recursive === 0) { u.recursive = null; sql.exec("PRAGMA recursive_triggers = OFF"); }
}
function __dropUndoTriggers(sql, u) {
  for (const t of u.tables) for (const x of ["i", "u", "d"]) sql.exec("DROP TRIGGER IF EXISTS " + __q(__UNDO_TRIGGER + t.i + x));
}
/** What a statement (or several in one exec) means for the log: write, many,
 *  and why it can't be recorded (full) */
function __undoLook(u, q) {
  const parts = __bare(q).split(";").map((s) => s.trim()).filter(Boolean);
  const out = { write: false, many: parts.length > 1, full: "" };
  for (const s of parts) {
    if (!/\b(insert|replace|update|delete|create|drop|alter|reindex|pragma)\b/i.test(s) || /^explain\b/i.test(s)) continue;
    if (/^pragma\b/i.test(s)) { if (/^pragma\s+\S*recursive_triggers\s*[=(]/i.test(s)) out.full = "it sets recursive_triggers"; continue; }
    if (/^select\b/i.test(s)) continue;
    out.write = true;
    if (/^(drop|alter|reindex|create)\b/i.test(s)) {
      const adds = /^create\s+(?:(?:unique\s+)?index|table|view)\b/i.test(s) || /^alter\s+table\s+\S+(?:\s*\.\s*\S+)?\s+add\s+(?!(?:constraint|check|foreign|unique|primary)\b)/i.test(s);
      if (!adds) out.full = out.full || "it changes the schema (" + s.split(/\s+/).slice(0, 2).join(" ").toUpperCase() + ")";
    } else if (!u.replaceOk && __REPLACES.test(s)) out.full = out.full || "it uses REPLACE and this app has triggers (INSERT ... ON CONFLICT DO UPDATE can be undone)";
  }
  if (out.write) {
    const text = String(q).toLowerCase();
    if (text.includes("_openpolsia_")) throw (u.failed = new Error(__TOUCHED));
    if (u.virtual.some((v) => text.includes(v))) out.full = out.full || "it writes to a virtual table (full-text search)";
  }
  return out;
}
/** The script's db.exec while its changes are recorded */
function __undoExec(sql, u, q, b) {
  if (u.failed) throw u.failed;
  if (u.mode !== "rows") return sql.exec(q, ...b);
  const look = __undoLook(u, q);
  if (look.full) { __undoFull(sql, u, look.full); return sql.exec(q, ...b); }
  const tally = () => sql.exec("SELECT total_changes() AS c, (SELECT MAX(n) FROM " + __q(u.log) + ") AS n").toArray()[0];
  const was = look.write ? tally() : null;
  let cur;
  try {
    cur = sql.exec(q, ...b);
  } catch (e) {
    // SQLite counts what triggers wrote also when the statement is undone
    const is = was && tally();
    if (is && is.n === was.n) u.extra += Number(is.c) - Number(was.c);
    // Ours, not the script's: the limit, or one more level of triggers or
    // a few more bytes than SQLite takes. The statement did nothing.
    const m = String((e && e.message) || e).match(/NO_BACKUP: ([\s\S]*?)(?:: SQLITE_[\s\S]*)?$|(too many levels of trigger recursion|string or blob too big)/);
    if (!m) throw e;
    const why = m[1] || "an undo can't record it (" + m[2] + ")";
    if (look.many) throw (u.failed = new Error("NO_BACKUP: " + why + ". Give each statement its own db.exec, or change fewer rows per script."));
    __undoFull(sql, u, why);
    return sql.exec(q, ...b);
  }
  if (look.write) {
    let size = 0;
    try { size = sql.databaseSize; } catch (e) {}
    if (size > u.size + 2 * u.b.rows.maxBytes) {
      u.size = size;
      __undoTooBig(sql, u, u.log);
    }
  }
  return cur;
}
function __undoTooBig(sql, u, table) {
  if (__dataBytes(sql, table, __slots(u.width)) <= u.b.rows.maxBytes) return false;
  __undoFull(sql, u, "it changes more than " + __mb(u.b.rows.maxBytes) + " of rows");
  return true;
}
/** Halfway or at the end: a full copy of the tables as they were before the
 *  script (the log's rows in place of the changed ones), and no log */
function __undoFull(sql, u, why) {
  try {
    const before = __changes(sql) || 0;
    const logged = __lastLogged(sql, u);
    __dropUndoTriggers(sql, u);
    __checkBackups(sql, u.points);
    const touched = new Set(sql.exec("SELECT DISTINCT t FROM " + __q(u.log)).toArray().map((r) => Number(r.t)));
    const from = (o) => {
      const t = u.tables.find((x) => x.name === o.name);
      if (!t || !touched.has(t.i)) return null;
      return "SELECT " + t.cols.map((c) => "x." + __q(c) + " AS " + __q(c)).join(", ") + " FROM " + __q(t.name) + " AS x WHERE " + __keySql(t.key, __ofAlias("x")) + " NOT IN (SELECT k FROM " + __q(u.log) + " WHERE t = " + t.i + ")"
        + " UNION ALL SELECT " + __slots(t.cols.length).join(", ") + " FROM " + __q(u.log) + " WHERE h = 1 AND n IN (SELECT MIN(n) FROM " + __q(u.log) + " WHERE t = " + t.i + " GROUP BY k)";
    };
    u.full = __backup(sql, u.b, { objs: u.objs, seq: u.seq, why, from });
    for (const t of [u.log, u.after]) {
      // (A cursor the script left open locks a DROP: emptied then, and
      // dropped before the next run)
      if (__exists(sql, t)) try { sql.exec("DROP TABLE " + __q(t)); } catch (e) { sql.exec("DELETE FROM " + __q(t)); }
    }
    u.points = __backupState(sql);
    u.mode = "full";
    __undoEnd(sql, u);
    u.extra += (__changes(sql) || 0) - before + logged;
  } catch (e) {
    throw (u.failed = e);
  }
}
/** Rows of total_changes() that are the undo's, not the script's */
function __undoOwn(sql, u) { return u.extra + (u.mode === "rows" ? __lastLogged(sql, u) : 0); }

/** After the script, in its transaction: the restore point */
function __undoDone(sql, u) {
  if (u.failed) throw u.failed;
  __checkBackups(sql, u.points);
  if (u.mode !== "rows") return Object.assign({ kind: "full" }, u.full);
  // What __undoLook let through only added to the schema
  const key = (o) => o.type + ":" + o.name;
  const now = new Map(__userObjects(sql).map((o) => [key(o), o]));
  const had = new Set(u.objs.map(key));
  const added = [];
  const odd = () => new Error("NO_BACKUP: the script changed the schema in a way an undo can't record.");
  for (const o of u.objs) {
    const n = now.get(key(o));
    if (!n) throw odd();
    if (n.sql === o.sql) continue;
    const t = u.tables.find((x) => o.type === "table" && x.name === o.name);
    if (!t) throw odd();
    const cols = __columns(sql, o.name);
    if (t.cols.some((c, i) => cols[i] !== c)) throw odd();
    if (cols.length > t.cols.length) added.push({ table: o.name, cols: cols.slice(t.cols.length) });
  }
  const made = [...now.values()].filter((o) => !had.has(key(o))).map((o) => ({ type: o.type, name: o.name }));
  const kept = Number(sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, " + __UNDO_TRIGGER.length + ") = ?", __UNDO_TRIGGER).toArray()[0].n);
  if (kept !== u.tables.length * 3 || made.some((o) => o.type === "trigger")) throw odd();
  __dropUndoTriggers(sql, u);
  __undoEnd(sql, u);
  if (__undoTooBig(sql, u, u.log)) return Object.assign({ kind: "full" }, u.full);
  sql.exec("CREATE TABLE " + __q(u.after) + " (n INTEGER PRIMARY KEY, t, h, " + __slots(u.width).join(", ") + ")");
  const tables = [];
  let rows = 0;
  for (const r of sql.exec("SELECT t, COUNT(*) AS n FROM " + __q(u.log) + " GROUP BY t ORDER BY t").toArray()) {
    const t = u.tables[Number(r.t)];
    const slots = __slots(t.cols.length);
    const here = "T.k0 IS NOT NULL";
    sql.exec("INSERT INTO " + __q(u.after) + " (n, t, h, " + slots.join(", ") + ") SELECT L.n, L.t, " + here + ", " + __slots(t.cols.length, "T").join(", ")
      + " FROM " + __q(u.log) + " AS L LEFT JOIN " + __rowsNow(t.name, t.key, t.cols) + " ON " + __onKey(t.key, t.cols, "L")
      + " WHERE L.n IN (SELECT MIN(n) FROM " + __q(u.log) + " WHERE t = " + t.i + " GROUP BY k)"
      + " AND CASE WHEN " + here + " THEN L.h = 0 OR NOT " + __joined(slots.map((c) => __same("T." + c, "L." + c)), " AND ", "1") + " ELSE L.h = 1 END");
    const n = Number(sql.exec("SELECT COUNT(*) AS n FROM " + __q(u.after) + " WHERE t = ?", t.i).toArray()[0].n);
    if (!n) continue;
    rows += n;
    tables.push({ i: t.i, name: t.name, cols: t.cols, rid: !!t.key.rid, pk: t.key.pk, rows: n });
  }
  if (__undoTooBig(sql, u, u.after)) return Object.assign({ kind: "full" }, u.full);
  const counters = (list) => new Map(list.map((s) => [s.name, s.seq]));
  const before = counters(u.seq), after = counters(__sequences(sql));
  const seq = [...new Set([...before.keys(), ...after.keys()])].map((name) => ({ name, seq: before.has(name) ? before.get(name) : null, after: after.has(name) ? after.get(name) : null })).filter((s) => s.seq !== s.after);
  const objects = [{ type: "undo", kind: "rows", copy: u.log, width: u.width, tables, made, added }, { type: "undo", copy: u.after }, { type: "undo", copy: "${prefix}rows_only" }];
  sql.exec("INSERT INTO ${list} (id, created_at, objects, seq) VALUES (?, ?, ?, ?)", u.b.id, new Date(u.b.now).toISOString(), JSON.stringify(objects), JSON.stringify(seq));
  return { id: u.b.id, kind: "rows", rows, tables: tables.length, made: made.filter((o) => o.type === "table").map((o) => o.name), columns: added.flatMap((a) => a.cols.map((c) => a.table + "." + c)) };
}
/** A table's rows now, as T: its key (k0) and columns as c0, c1, ... */
function __rowsNow(name, key, cols, all) {
  return "(SELECT " + (key.rid || __q(key.pk[0])) + " AS k0, " + (key.rid ? "" : __keySql(key, (c) => __q(c)) + " AS kx, ") + cols.map((c, i) => __q(c) + " AS c" + i).concat((all || []).map((c, i) => __q(c) + " AS d" + i)).join(", ") + " FROM " + __q(name) + ") AS T";
}
/** ... joined to the log's key; by the primary key's index, then exactly */
function __onKey(key, cols, log) {
  return key.rid ? "T.k0 = " + log + ".k" : key.pk.map((p) => { const c = "c" + cols.indexOf(p); return "T." + c + " = " + log + "." + c; }).join(" AND ") + " AND T.kx = " + log + ".k";
}

// ---------- Undo ----------

/** The rows' restore point of this id, or null (a full copy, or none) */
function __undoPoint(sql, id) {
  const row = __exists(sql, "${list}") ? sql.exec("SELECT * FROM ${list} WHERE id = ?", id).toArray()[0] : null;
  if (!row) return null;
  const o = JSON.parse(row.objects);
  return o[0] && o[0].kind === "rows" ? Object.assign({ log: o[0].copy, after: o[1].copy, seq: JSON.parse(row.seq || "[]") }, o[0]) : null;
}
/** Work on the whole database with foreign keys off: their actions would
 *  delete or change rows saved since (and a DROP TABLE runs them). SQLite
 *  switches them only between transactions, so the object's other events
 *  wait until they are on again. */
async function __withoutKeys(storage, ctx, fn) {
  const sql = storage.sql;
  const fk = () => Number(sql.exec("PRAGMA foreign_keys").toArray()[0].foreign_keys);
  const work = async () => {
    const on = fk() === 1;
    if (on) {
      if (storage.sync) await storage.sync();
      sql.exec("PRAGMA foreign_keys = OFF");
      if (fk() === 1) throw new Error("The database is busy. Try again in a minute.");
    }
    try { return fn(on); } finally {
      if (on) {
        if (storage.sync) await storage.sync();
        sql.exec("PRAGMA foreign_keys = ON");
      }
    }
  };
  if (!ctx || typeof ctx.blockConcurrencyWhile !== "function") return work();
  // (A callback that throws would reset the object)
  const out = await ctx.blockConcurrencyWhile(async () => { try { return { ok: await work() }; } catch (e) { return { error: e }; } });
  if (out.error) throw out.error;
  return out.ok;
}
/** Undo a run recorded by row. A row that can't go back is left as it is,
 *  and the rest done again without it, until everything fits. */
function __undoRows(storage, point, fkOn) {
  const left = new Map(), keep = new Set();
  for (let i = 0; i < 100; i++) {
    let report, again = false;
    try {
      storage.transactionSync(() => {
        report = __undoTry(storage.sql, point, left, keep, fkOn);
        if (!report) { again = true; throw new Error("again"); }
      });
      return report;
    } catch (e) {
      if (!again) throw e;
    }
  }
  throw new Error("Too many rows depend on what was saved after the script.");
}
function __undoTry(sql, p, left, keep, fkOn) {
  for (const t of [p.log, p.after]) if (!__exists(sql, t)) throw new Error("NO_RESTORE_POINT: a part of this restore point is missing.");
  const L = __q(p.log), A = __q(p.after), W = __q("${prefix}work");
  const report = { kind: "rows", back: 0, left: 0, tables: [], removed: [], columns: [], stayed: [] };
  const num = (q, ...b) => Number(sql.exec(q, ...b).toArray()[0].n);
  const seqNow = new Map(__sequences(sql).map((s) => [s.name, s.seq]));
  const objs = __userObjects(sql);
  const isTable = new Set(objs.filter((o) => o.type === "table").map((o) => o.name));
  const dropped = new Set(p.made.filter((m) => m.type === "table" && isTable.has(m.name) && !keep.has(m.name)).map((m) => m.name));
  // Foreign keys broken already aren't the undo's
  const tables = p.tables.map((t) => Object.assign({ key: isTable.has(t.name) ? __keyOf(sql, t.name) : null }, t));
  const names = new Set([...tables.map((t) => t.name), ...dropped]);
  const lower = new Set([...names].map((n) => n.toLowerCase()));
  const children = !fkOn ? [] : [...isTable].filter((n) => names.has(n) || sql.exec("PRAGMA foreign_key_list(" + __q(n) + ")").toArray().some((f) => lower.has(String(f.table).toLowerCase())));
  const broken = (n) => {
    try { return sql.exec('SELECT CAST("rowid" AS TEXT) AS r, "parent" AS parent, "fkid" AS fk FROM pragma_foreign_key_check(?)', n).toArray().map((v) => Object.assign({ child: n, id: n + "|" + v.r + "|" + v.fk }, v)); } catch (e) { return []; }
  };
  const was = new Set(children.flatMap(broken).map((v) => v.id));
  const triggers = objs.filter((o) => o.type === "trigger");
  for (const o of triggers) sql.exec("DROP TRIGGER " + __q(o.name));
  // W: what happens to each row. act 1: goes, 2: comes back, 3: changed back,
  // 8: deleted since, 9: changed or made again since; part: a column of it
  // was changed again since
  sql.exec("DROP TABLE IF EXISTS " + W);
  sql.exec("CREATE TABLE " + W + " (n INTEGER PRIMARY KEY, t, act, part, " + __slots(__UNDO_COLS).join(", ") + ")");
  const skipped = JSON.stringify([...left.keys()]);
  const live = [];
  for (const t of tables) {
    const k = t.key;
    if (!k || !!k.rid !== t.rid || k.pk.join("\n") !== t.pk.join("\n") || t.pk.some((c) => !k.cols.includes(c))) {
      report.left += t.rows;
      report.tables.push({ name: t.name, back: 0, left: t.rows, gone: !k });
      continue;
    }
    if (k.cols.length > __UNDO_COLS) throw new Error("The table " + t.name + " has more than " + __UNDO_COLS + " columns now.");
    const slot = (c) => t.cols.indexOf(c);
    const both = k.cols.filter((c) => slot(c) >= 0);
    const mine = new Set((p.added.find((a) => a.table === t.name) || { cols: [] }).cols);
    // (A column the app got since counts as untouched at its default)
    const news = k.cols.filter((c) => slot(c) < 0);
    const d = (c) => "T.d" + k.cols.indexOf(c);
    const same = __joined(both.map((c) => __same(d(c), "A.c" + slot(c))).concat(news.filter((c) => !mine.has(c)).map((c) => "(" + d(c) + " IS (" + k.defaults[c] + "))")), " AND ", "1");
    const image = k.cols.map((c) => {
      const s = slot(c), now = d(c);
      return s < 0 ? now : "CASE WHEN A.h = 0 THEN L.c" + s + " WHEN " + __same(now, "A.c" + s) + " THEN L.c" + s + " ELSE " + now + " END";
    });
    const again = __joined(both.map((c) => "(NOT " + __same("L.c" + slot(c), "A.c" + slot(c)) + " AND NOT " + __same(d(c), "A.c" + slot(c)) + ")"), " OR ", "0");
    sql.exec("INSERT INTO " + W + " (n, t, act, part, " + __slots(k.cols.length).join(", ") + ") SELECT A.n, A.t, CASE WHEN T.k0 IS NULL THEN CASE WHEN L.h = 0 THEN 0 WHEN A.h = 0 THEN 2 ELSE 8 END WHEN A.h = 0 THEN 9 WHEN L.h = 1 THEN 3 WHEN " + same + " THEN 1 ELSE 9 END, "
      + "L.h = 1 AND A.h = 1 AND T.k0 IS NOT NULL AND " + again + ", " + image.join(", ")
      + " FROM " + A + " AS A JOIN " + L + " AS L ON L.n = A.n LEFT JOIN " + __rowsNow(t.name, k, t.rid ? [] : t.cols.map((c) => (k.cols.includes(c) ? c : k.pk[0])), k.cols) + " ON " + __onKey(k, t.cols, "L")
      + " WHERE A.t = " + t.i + " AND A.n NOT IN (SELECT value FROM json_each(?))", skipped);
    live.push({ t, k, both, news });
  }
  for (const { t, k } of live) {
    const rows = " FROM " + W + " AS W JOIN " + L + " AS L ON L.n = W.n WHERE W.t = " + t.i + " AND W.act IN (1, 3)";
    if (t.rid) sql.exec("DELETE FROM " + __q(t.name) + " WHERE " + k.rid + " IN (SELECT L.k" + rows + ")");
    else {
      const pk = k.pk.map((c) => "A.c" + t.cols.indexOf(c)).join(", ");
      sql.exec("DELETE FROM " + __q(t.name) + " WHERE (" + k.pk.map(__q).join(", ") + ") IN (SELECT " + pk + " FROM " + W + " AS W JOIN " + A + " AS A ON A.n = W.n WHERE W.t = " + t.i + " AND W.act IN (1, 3)) AND " + __keySql(k, (c) => __q(c)) + " IN (SELECT L.k" + rows + ")");
    }
  }
  // What the script added to the schema, unless something newer uses it
  const made = (o) => p.made.some((m) => m.type === o.type && m.name === o.name);
  const uses = (name) => {
    const word = new RegExp("(^|[^\\w$])" + name.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&") + "([^\\w$]|$)", "i");
    return objs.some((o) => (o.type === "trigger" || o.type === "view") && !made(o) && !dropped.has(o.tbl_name) && word.test(String(o.sql)));
  };
  for (const m of p.made) if (isTable.has(m.name) && m.type === "table" && (keep.has(m.name) || uses(m.name))) { dropped.delete(m.name); report.stayed.push(m.name); }
  for (const type of ["index", "view", "table"]) {
    for (const o of objs) {
      if (o.type !== type || !made(o) || report.stayed.includes(o.tbl_name)) continue;
      if (type === "view" && uses(o.name)) { report.stayed.push(o.name); continue; }
      if (type === "table") report.removed.push({ name: o.name, rows: __count(sql, o.name) });
      sql.exec("DROP " + type.toUpperCase() + " " + __q(o.name));
    }
  }
  for (const { t, k, both, news } of live) {
    const put = (act, cols) => {
      const at = cols.map((c) => "W.c" + k.cols.indexOf(c));
      // (OR ABORT: also when the table says ON CONFLICT REPLACE, which would
      // take a newer row away)
      const into = "INSERT OR ABORT INTO " + __q(t.name) + " (" + (t.rid ? [k.rid] : []).concat(cols.map(__q)).join(", ") + ") SELECT " + (t.rid ? ["L.k"] : []).concat(at).join(", ") + " FROM " + W + " AS W JOIN " + L + " AS L ON L.n = W.n WHERE W.t = " + t.i + " AND W.act = " + act;
      try { sql.exec(into); return; } catch (e) { if (!/constraint|mismatch|cannot store/i.test(String(e && e.message))) throw e; }
      // One by one, to see which
      for (const r of sql.exec("SELECT n FROM " + W + " WHERE t = " + t.i + " AND act = " + act + " ORDER BY n").toArray()) {
        try { sql.exec(into + " AND W.n = ?", r.n); } catch (e) { left.set(Number(r.n), t.i); }
      }
      return true;
    };
    const no = [put(3, k.cols), put(2, both)];
    if (no.some(Boolean)) return null;
  }
  // Columns: after the rows, so a column that stays does no harm
  for (const a of p.added) {
    if (!isTable.has(a.table)) continue;
    const now = __columns(sql, a.table);
    for (const c of a.cols) {
      if (!now.includes(c)) continue;
      try {
        if (uses(c)) throw new Error("used");
        sql.exec("ALTER TABLE " + __q(a.table) + " DROP COLUMN " + __q(c));
        report.columns.push(a.table + "." + c);
      } catch (e) { report.stayed.push(a.table + "." + c); }
    }
  }
  // Foreign keys: a row without its parent now stays as it was; so does a
  // parent that newer rows refer to
  let again = false, stuck = false;
  for (const n of children) {
    if (dropped.has(n)) continue;
    for (const v of broken(n)) {
      if (was.has(v.id)) continue;
      const parent = [...dropped].find((x) => x.toLowerCase() === String(v.parent).toLowerCase());
      if (parent) { keep.add(parent); again = true; continue; }
      const child = live.find((x) => x.t.name === n);
      const add = (t, rows) => { for (const r of rows) { left.set(Number(r.n), t.i); again = true; } return rows.length > 0; };
      if (child && v.r !== null && add(child.t, sql.exec("SELECT W.n FROM " + W + " AS W JOIN " + L + " AS L ON L.n = W.n WHERE W.t = ? AND W.act IN (2, 3) AND L.k = CAST(? AS INTEGER)", child.t.i, v.r).toArray())) continue;
      const up = live.find((x) => x.t.name.toLowerCase() === String(v.parent).toLowerCase());
      if (up) {
        const fk = sql.exec("PRAGMA foreign_key_list(" + __q(n) + ")").toArray().filter((f) => Number(f.id) === Number(v.fk)).sort((a, b) => a.seq - b.seq);
        const pk = sql.exec("PRAGMA table_xinfo(" + __q(up.t.name) + ")").toArray().filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk).map((c) => String(c.name));
        const on = fk.map((f, i) => "A.c" + up.t.cols.findIndex((c) => c.toLowerCase() === String(f.to === null ? pk[i] : f.to).toLowerCase()) + " = C." + __q(f.from));
        const ck = __keyOf(sql, n);
        if (!on.some((x) => x.startsWith("A.c-1")) && add(up.t, sql.exec("SELECT DISTINCT W.n FROM " + W + " AS W JOIN " + A + " AS A ON A.n = W.n JOIN " + __q(n) + " AS C ON " + on.join(" AND ") + " WHERE W.t = " + up.t.i + " AND W.act IN (1, 3)" + (v.r !== null && ck && ck.rid ? " AND C." + ck.rid + " = CAST(? AS INTEGER)" : ""), ...(v.r !== null && ck && ck.rid ? [v.r] : [])).toArray())) continue;
      }
      if (child && v.r === null && add(child.t, sql.exec("SELECT n FROM " + W + " WHERE t = ? AND act IN (2, 3)", child.t.i).toArray())) continue;
      stuck = true;
    }
  }
  if (again) return null;
  if (stuck) throw new Error("Rows saved after the script depend on what it changed.");
  const gone = (o) => dropped.has(o.tbl_name) && !sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", o.tbl_name).toArray().length;
  for (const o of triggers) if (!gone(o)) sql.exec(o.sql);
  // AUTOINCREMENT goes on from where it was, unless it was used since (and
  // the rows put back above don't count)
  const seqs = new Map(p.seq.map((s) => [s.name, s]));
  const seqEnd = new Map(__sequences(sql).map((s) => [s.name, s.seq]));
  for (const name of new Set([...seqs.keys(), ...live.map((x) => x.t.name)])) {
    if (dropped.has(name)) continue;
    const s = seqs.get(name), now = seqNow.has(name) ? seqNow.get(name) : null;
    const to = s && now === s.after ? s.seq : now;
    if (to === (seqEnd.has(name) ? seqEnd.get(name) : null)) continue;
    sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", name);
    if (to !== null) sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", name, to);
  }
  for (const { t } of live) {
    const back = num("SELECT COUNT(*) AS n FROM " + W + " WHERE t = ? AND act IN (1, 2, 3) AND NOT part", t.i);
    const not = num("SELECT COUNT(*) AS n FROM " + W + " WHERE t = ? AND (act IN (8, 9) OR part)", t.i) + [...left.values()].filter((i) => i === t.i).length;
    report.back += back;
    report.left += not;
    const e = { name: t.name, back, left: not };
    if (not && t.rid) e.ids = sql.exec("SELECT CAST(L.k AS TEXT) AS k FROM " + L + " AS L LEFT JOIN " + W + " AS W ON W.n = L.n WHERE L.t = ? AND (W.act IN (8, 9) OR W.part OR L.n IN (SELECT value FROM json_each(?))) ORDER BY L.n LIMIT 5", t.i, skipped).toArray().map((r) => r.k);
    report.tables.push(e);
  }
  sql.exec("DROP TABLE " + W);
  return report;
}
`;
