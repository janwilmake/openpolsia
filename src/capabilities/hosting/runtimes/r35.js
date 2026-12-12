// Frozen app runtime r35: wrapperSource, runtimeModuleSource and
// cachesModuleSource of app-runtime.ts as released (on top of e40d46e7), written by scripts/runtime-freeze.mjs.
// Never edit this file: app versions pinned to r35 run exactly this code.
// The rules are at the top of app-runtime.ts.
// src/capabilities/hosting/app-undo.ts
var rowUndoSource = (list, prefix) => String.raw`const __UNDO_COLS = 94;
const __UNDO_TRIGGER = "_openpolsia_undo_";
const __KEPT = "_openpolsia_kept_";
${/** REPLACE as a conflict rule (or statement), not the function */
""}
const __REPLACES = /\breplace\b(?!\s*\()/i;
${/** SQL without its comments, and with q for each string and quoted name */
""}
function __bare(q) {
  return String(q || "").replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]/g, (m) => (m[0] === "-" || m[0] === "/" ? " " : " q "));
}
${/** It names a table of ours: not just in a value's text. ('...' is a name
*  where SQL expects one: DELETE FROM '_openpolsia_x') */
""}
function __oursIn(q) {
  if (/(^|[^\w$])_openpolsia_/i.test(__bare(q))) return true;
  const s = String(q).replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (m) => (m[0] === "-" || m[0] === "/" ? " " : m));
  for (const m of s.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]/g)) {
    if (!/^._openpolsia_/i.test(m[0])) continue;
    if (m[0][0] !== "'" || /(?:\b(?:into|update|from|join|table|on|trigger|index|view|exists|to|replace|abort|fail|ignore|rollback|reindex)|\.)\s*$/i.test(s.slice(0, m.index))) return true;
  }
  return false;
}
${/** a AND b AND ..., nested as flat as it goes (SQLite's depth limit is 100) */
""}
function __joined(list, op, empty) {
  if (list.length < 2) return list[0] || empty;
  const m = list.length >> 1;
  return "(" + __joined(list.slice(0, m), op) + op + __joined(list.slice(m), op) + ")";
}
${/** The same value: type and bytes, whatever the column's collation */
""}
function __same(a, b) { return "(typeof(" + a + ") = typeof(" + b + ") AND +" + a + " IS +" + b + " COLLATE BINARY)"; }
function __slots(n, alias) { return Array.from({ length: n }, (_, i) => (alias ? alias + "." : "") + "c" + i); }
${/** How a table's rows are told apart: the rowid, or the primary key's values
*  (WITHOUT ROWID). null: neither can be named. */
""}
function __keyOf(sql, name) {
  const info = sql.exec("PRAGMA table_xinfo(" + __q(name) + ")").toArray();
  const names = info.map((c) => String(c.name).toLowerCase());
  const t = sql.exec("SELECT wr FROM pragma_table_list(?) WHERE schema = 'main'", name).toArray()[0];
  const pks = info.filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk);
  const cols = info.filter((c) => !(Number(c.hidden) >= 1)).map((c) => String(c.name));
  const defaults = {};
  for (const c of info) defaults[c.name] = c.dflt_value === null || c.dflt_value === undefined ? "NULL" : String(c.dflt_value).replace(/^"([\s\S]*)"$/, (m, v) => "'" + v.replace(/""/g, '"').replace(/'/g, "''") + "'");
  if (t && Number(t.wr)) return { rid: null, pk: pks.map((c) => String(c.name)), alias: null, cols, defaults };
  const rid = ["rowid", "_rowid_", "oid"].find((r) => !names.includes(r));
  ${/* The column that is the rowid (INTEGER PRIMARY KEY; with DESC it isn't,
 and has an index of its own) */
""}
  const alias = pks.length === 1 && /^integer$/i.test(pks[0].type) && !sql.exec("PRAGMA index_list(" + __q(name) + ")").toArray().some((i) => i.origin === "pk") ? String(pks[0].name) : null;
  return rid ? { rid, pk: [], alias, cols, defaults } : null;
}
${/** A table's own keys, each a list of columns: the primary key, then every
*  UNIQUE of stored columns (any: also of columns that may be NULL). */
""}
function __keysOf(sql, name, any) {
  const info = new Map(sql.exec("PRAGMA table_xinfo(" + __q(name) + ")").toArray().map((c) => [Number(c.cid), c]));
  const pk = [...info.values()].filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk).map((c) => String(c.name));
  const keys = pk.length ? [pk] : [];
  ${/* on: the collations of its index, so a lookup can use it */
""}
  for (const i of sql.exec("PRAGMA index_list(" + __q(name) + ")").toArray()) {
    if (!Number(i.unique) || Number(i.partial)) continue;
    const parts = sql.exec("PRAGMA index_xinfo(" + __q(i.name) + ")").toArray().filter((c) => Number(c.key)), cols = parts.map((c) => info.get(Number(c.cid)));
    const on = parts.map((c) => " COLLATE " + __q(c.coll));
    if (i.origin === "pk") pk.on = on;
    else if (cols.every((c) => c && !Number(c.hidden) && (any || Number(c.notnull)))) keys.push(Object.assign(cols.map((c) => String(c.name)), { on }));
  }
  return keys;
}
${/** The mark on a table whose rows are found by their rowid or number: a
*  trigger that never fires. It goes with the table when that is dropped,
*  so a table without its mark was made again. */
""}
function __keepMark(sql, mark, table) { sql.exec("CREATE TRIGGER " + __q(mark) + " AFTER UPDATE ON " + __q(table) + " WHEN 0 BEGIN SELECT 1; END"); }
function __marksOn(sql, table) {
  return sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND substr(name, 1, " + __KEPT.length + ") = ?", table, __KEPT).toArray().map((r) => r.name);
}
${/** The key of the row an alias stands for, as one exact value */
""}
function __keySql(key, of) {
  if (key.rid) return of(key.rid, true);
  return __exact(key.pk.map((p) => of(p)));
}
function __exact(list) {
  return __joined(list.map((c) => "CASE typeof(" + c + ") WHEN 'text' THEN 't' || hex(" + c + ") WHEN 'blob' THEN 'b' || hex(" + c + ") ELSE quote(" + c + ") END"), " || ',' || ", "''");
}
const __ofAlias = (a) => (c, raw) => a + "." + (raw ? c : __q(c));
function __sequences(sql) {
  try { return __exists(sql, "sqlite_sequence") ? sql.exec("SELECT name, seq FROM sqlite_sequence").toArray() : []; } catch (e) { return []; }
}
function __lastLogged(sql, u) { return Number(sql.exec("SELECT COALESCE(MAX(n), 0) AS n FROM " + __q(u.log)).toArray()[0].n); }

${/** Before the script: record its changes by row, or copy the tables now when
*  that can't work here. The state goes to __undoExec and __undoDone. */
""}
function __undoStart(sql, b) {
  __pruneBackups(sql, b);
  const objs = __userObjects(sql);
  const u = { b, mode: "full", objs, seq: __sequences(sql), log: "${prefix}" + b.id + "_log", after: "${prefix}" + b.id + "_after", extra: 0, failed: null, full: null, points: [], tables: [], virtual: [], triggers: 0, recursive: null, size: 0 };
  let why = b.rows ? "" : "full";
  const triggers = objs.filter((o) => o.type === "trigger");
  u.virtual = objs.filter((o) => o.type === "table" && __VTABLE.test(o.sql)).map((o) => o.name.toLowerCase());
  ${/* Written by SQLite itself, so no trigger sees it: an index the app's own
 triggers keep can't be recorded */
""}
  if (u.virtual.some((v) => /["'\x60\]]/.test(v) || triggers.some((t) => t.sql.toLowerCase().includes(v)))) why = why || "its triggers write to a virtual table (full-text search)";
  ${/* An AFTER trigger that drops the row's other triggers could hide an insert */
""}
  if (triggers.some((t) => /^\s*create\s+trigger\s+(?:if\s+not\s+exists\s+)?\S+\s+after\b[\s\S]*\braise\s*\(\s*ignore\b/i.test(__bare(t.sql)))) why = why || "one of its triggers uses RAISE(IGNORE)";
  ${/* REPLACE deletes the rows in its way without firing triggers, unless
 recursive triggers are on; those would change what the app's own
 triggers do, so with any of them a REPLACE needs the full copy: in a
 statement (__undoLook), or in the app's tables and triggers themselves */
""}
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
    ${/* (For a full copy made halfway: the columns before the script) */
""}
    o.cols = key ? key.cols : __columns(sql, o.name);
    if (key && key.rid) o.rid = key.rid;
    o.marks = __marksOn(sql, o.name);
    u.tables.push({ i, name: o.name, sql: o.sql, key, cols: key ? key.cols : [], ok: !!key && key.cols.length <= __UNDO_COLS });
  }
  u.width = Math.max(1, ...u.tables.filter((t) => t.ok).map((t) => t.cols.length));
  sql.exec("CREATE TABLE " + __q(u.log) + " (n INTEGER PRIMARY KEY, t, k, h, " + __slots(u.width).join(", ") + ")");
  const stop = (text) => "RAISE(ABORT, '" + ("NO_BACKUP: " + text).replace(/'/g, "''") + "')";
  const limit = "SELECT " + stop("it changes more than " + b.rows.maxRows + " rows") + " WHERE (SELECT MAX(n) FROM " + __q(u.log) + ") > " + b.rows.maxRows + ";";
  for (const t of u.tables) {
    const on = (x, when, body) => ++u.triggers && sql.exec("CREATE TRIGGER " + __q(__UNDO_TRIGGER + t.i + x) + " " + when + " ON " + __q(t.name) + " BEGIN " + body + " END");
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
    ${/* A changed key. Before: that the new one was free (a row in its way is
 logged as deleted). After, so only when it happened (not with OR
 IGNORE), and with the key it really got (OR REPLACE puts the default
 in a key's NULL): where the row came from, as h. */
""}
    const moved = k("new") + " IS NOT " + k("old");
    const there = __q(t.name) + " AS x WHERE " + (t.key.rid ? "" : t.key.pk.map((p) => "x." + __q(p) + " = new." + __q(p) + " AND ").join("")) + k("x") + " = " + k("new");
    on("i", "AFTER INSERT", into(pkSlots) + "VALUES (" + t.i + ", " + k("new") + ", 0" + pk("new") + "); " + limit);
    on("d", "BEFORE DELETE", old + limit);
    on("u", "BEFORE UPDATE", old + into(pkSlots) + "SELECT " + t.i + ", " + k("new") + ", 'free'" + pk("new") + " WHERE " + moved + " AND NOT EXISTS (SELECT 1 FROM " + there + "); " + limit);
    on("k", "AFTER UPDATE", into(pkSlots) + "SELECT " + t.i + ", " + k("new") + ", 'from ' || " + k("old") + pk("new") + " WHERE " + moved + "; " + limit);
  }
  if (!u.replaceOk && !triggers.length) {
    sql.exec("PRAGMA recursive_triggers = ON");
    u.recursive = 0;
    u.replaceOk = rec() === 1;
  }
  u.mode = "rows";
  return u;
}
${/** The app's setting back (also when the script failed) */
""}
function __undoEnd(sql, u) {
  if (u && u.recursive === 0) { u.recursive = null; sql.exec("PRAGMA recursive_triggers = OFF"); }
}
function __dropUndoTriggers(sql, u) {
  for (const t of u.tables) for (const x of ["i", "u", "d", "k"]) sql.exec("DROP TRIGGER IF EXISTS " + __q(__UNDO_TRIGGER + t.i + x));
}
${/** What a statement (or several in one exec) means for the log: write, many,
*  and why it can't be recorded (full) */
""}
function __undoLook(u, q) {
  const parts = __bare(q).split(";").map((s) => s.trim()).filter(Boolean);
  const out = { write: false, many: parts.length > 1, full: "" };
  for (const s of parts) {
    if (!/\b(insert|replace|update|delete|create|drop|alter|reindex|pragma)\b/i.test(s) || /^explain\b/i.test(s)) continue;
    if (/^pragma\b/i.test(s)) { if (/^pragma\s+\S*recursive_triggers\s*[=(]/i.test(s)) out.full = "it sets recursive_triggers"; continue; }
    if (/^select\b/i.test(s)) continue;
    out.write = true;
    if (/^(drop|alter|reindex|create)\b/i.test(s)) {
      const adds = /^create\s+(?:(?:unique\s+)?index|table|view)\b/i.test(s) || /^alter\s+table\s+\S+(?:\s*\.\s*\S+)?\s+add\s+(?!(?:constraint|check|foreign|unique|primary)\b)/i.test(s) && !/\b(?:rowid|_rowid_|oid)\b/i.test(q);
      if (!adds) out.full = out.full || "it changes the schema (" + s.split(/\s+/).slice(0, 2).join(" ").toUpperCase() + ")";
    } else if (!u.replaceOk && __REPLACES.test(s)) out.full = out.full || "it uses REPLACE and this app has triggers (INSERT ... ON CONFLICT DO UPDATE can be undone)";
  }
  if (out.write) {
    const text = String(q).toLowerCase();
    if (__oursIn(q)) throw (u.failed = new Error(__TOUCHED));
    if (u.virtual.some((v) => text.includes(v))) out.full = out.full || "it writes to a virtual table (full-text search)";
  }
  return out;
}
${/** The script's db.exec while its changes are recorded */
""}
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
    ${/* SQLite counts what triggers wrote also when the statement is undone */
""}
    const is = was && tally();
    if (is && is.n === was.n) u.extra += Number(is.c) - Number(was.c);
    ${/* Ours, not the script's: the limit, or one more level of triggers or
 a few more bytes than SQLite takes. The statement did nothing. */
""}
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
${/** Halfway or at the end: a full copy of the tables as they were before the
*  script (the log's rows in place of the changed ones), and no log */
""}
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
      const rid = t.key.rid;
      return "SELECT " + (rid ? "x." + rid + ", " : "") + t.cols.map((c) => "x." + __q(c) + " AS " + __q(c)).join(", ") + " FROM " + __q(t.name) + " AS x WHERE " + __keySql(t.key, __ofAlias("x")) + " NOT IN (SELECT k FROM " + __q(u.log) + " WHERE t = " + t.i + ")"
        + " UNION ALL SELECT " + (rid ? "k, " : "") + __slots(t.cols.length).join(", ") + " FROM " + __q(u.log) + " WHERE h = 1 AND n IN (SELECT MIN(n) FROM " + __q(u.log) + " WHERE t = " + t.i + " GROUP BY k)";
    };
    u.full = __backup(sql, u.b, { objs: u.objs, seq: u.seq, why, from });
    for (const t of [u.log, u.after]) {
      ${/* (A cursor the script left open locks a DROP: emptied then, and
 dropped before the next run) */
""}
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
${/** Rows of total_changes() that are the undo's, not the script's */
""}
function __undoOwn(sql, u) { return u.extra + (u.mode === "rows" ? __lastLogged(sql, u) : 0); }

${/** After the script, in its transaction: the restore point */
""}
function __undoDone(sql, u) {
  if (u.failed) throw u.failed;
  __checkBackups(sql, u.points);
  if (u.mode !== "rows") return Object.assign({ kind: "full" }, u.full);
  ${/* What __undoLook let through only added to the schema */
""}
  const key = (o) => o.type + ":" + o.name;
  const now = new Map(__userObjects(sql).map((o) => [key(o), o]));
  const had = new Set(u.objs.map(key));
  const added = [];
  let wide = "";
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
    if (cols.length > __UNDO_COLS) wide = "the table " + o.name.slice(0, 60) + " gets more than " + __UNDO_COLS + " columns";
  }
  const made = [...now.values()].filter((o) => !had.has(key(o))).map((o) => ({ type: o.type, name: o.name }));
  const kept = Number(sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, " + __UNDO_TRIGGER.length + ") = ?", __UNDO_TRIGGER).toArray()[0].n);
  if (kept !== u.triggers || made.some((o) => o.type === "trigger")) throw odd();
  __dropUndoTriggers(sql, u);
  __undoEnd(sql, u);
  const full = (why) => { if (why) __undoFull(sql, u, why); return Object.assign({ kind: "full" }, u.full); };
  if (wide) return full(wide);
  if (__undoTooBig(sql, u, u.log)) return full();
  ${/* Per row: h, is it there after the script; b, its n in the log when it
 was there before; s, 1: the same row all along, 2: replaced in place
 (INSERT OR REPLACE), 0: deleted and inserted; k, its rowid */
""}
  sql.exec("CREATE TABLE " + __q(u.after) + " (n INTEGER PRIMARY KEY, t, h, b, s, k, " + __slots(u.width).join(", ") + ")");
  const tables = [];
  let rows = 0;
  for (const r of sql.exec("SELECT t, COUNT(*) AS n FROM " + __q(u.log) + " GROUP BY t ORDER BY t").toArray()) {
    const t = u.tables[Number(r.t)];
    ${/* The key the undo finds each row by: the table's own; without one the
 rowid, as long as the table is the same one */
""}
    const uk = __keysOf(sql, t.name).find((k) => k.every((c) => t.cols.includes(c))) || null;
    if (!__pairs(sql, u, t, uk)) return full("its triggers change the keys of rows");
    const n = Number(sql.exec("SELECT COUNT(*) AS n FROM " + __q(u.after) + " WHERE t = ?", t.i).toArray()[0].n);
    if (!n) continue;
    rows += n;
    ${/* Ids SQLite gives again once the last row is gone */
""}
    const again = !!t.key.rid && (!uk || (!!t.key.alias && !/\bautoincrement\b/i.test(__bare(t.sql))));
    ${/* (A numbered table made again may have numbered its rows again too) */
""}
    const numbered = !!t.key.alias;
    let mark = null;
    if (numbered || sql.exec("SELECT 1 FROM " + __q(u.after) + " WHERE t = ? AND h AND " + (uk ? "(" + uk.map((c) => "c" + t.cols.indexOf(c) + " IS NULL").join(" OR ") + ")" : "1") + " LIMIT 1", t.i).toArray().length) {
      mark = __KEPT + u.b.id + "_" + t.i;
      __keepMark(sql, mark, t.name);
    }
    tables.push({ i: t.i, name: t.name, cols: t.cols, uk, again, numbered, mark, rows: n });
  }
  if (__undoTooBig(sql, u, u.after)) return full();
  const counters = (list) => new Map(list.map((s) => [s.name, s.seq]));
  const before = counters(u.seq), after = counters(__sequences(sql));
  const seq = [...new Set([...before.keys(), ...after.keys()])].map((name) => ({ name, seq: before.has(name) ? before.get(name) : null, after: after.has(name) ? after.get(name) : null })).filter((s) => s.seq !== s.after);
  const objects = [{ type: "undo", kind: "rows", copy: u.log, width: u.width, tables, made, added }, { type: "undo", copy: u.after }, { type: "undo", copy: "${prefix}rows_only" }];
  sql.exec("INSERT INTO ${list} (id, created_at, objects, seq) VALUES (?, ?, ?, ?)", u.b.id, new Date(u.b.now).toISOString(), JSON.stringify(objects), JSON.stringify(seq));
  return { id: u.b.id, kind: "rows", rows, tables: tables.length, made: made.filter((o) => o.type === "table").map((o) => o.name), columns: added.flatMap((a) => a.cols.map((c) => a.table + "." + c)) };
}
${/** The rows of a table that the script changed, each with the one it was */
""}
function __pairs(sql, u, t, uk) {
  const L = __q(u.log), A = __q(u.after), slots = __slots(t.cols.length);
  const here = "T.k0 IS NOT NULL";
  const add = (b, s, where, ...v) => sql.exec("INSERT INTO " + A + " (t, h, b, s, k, " + slots.join(", ") + ") SELECT L.t, " + here + ", " + b + ", " + s + ", " + (t.key.rid ? "CASE WHEN " + here + " THEN L.k END" : "NULL") + ", " + slots.map((c) => "T." + c).join(", ")
    + " FROM " + L + " AS L LEFT JOIN " + __rowsNow(t.name, t.key, t.cols) + " ON " + __onKey(t.key, t.cols, "L") + (b === "B.n" ? " JOIN " + L + " AS B ON B.n = ?" : "") + " WHERE " + where, ...v);
  const among = (not) => "L.n " + (not ? "NOT " : "") + "IN (SELECT value FROM json_each(?))";
  const differs = (b) => "NOT " + __joined(slots.map((c) => __same("T." + c, b + "." + c)), " AND ", "1");
  ${/* The log again, in its order. first: a key's first entry, that says what
 was there before; now: the row under a key, as the first entry of the
 key it had before the script (0: a new row). An UPDATE keeps both, and a
 deleted row shows by what comes under its key, or by nothing there. */
""}
  const first = new Map(), now = new Map(), after = new Map(), were = [];
  let last = null;
  if (sql.exec("SELECT 1 FROM " + L + " WHERE t = ? AND h IS NOT 1 LIMIT 1", t.i).toArray().length) {
    for (const r of sql.exec("SELECT n, CAST(k AS TEXT) AS k, CAST(h AS TEXT) AS h FROM " + L + " WHERE t = ? ORDER BY n", t.i)) {
      if (!first.has(r.k)) {
        first.set(r.k, r.n);
        if (r.h === "1") { now.set(r.k, r.n); were.push(r.n); }
      }
      if (r.h === "0") { now.set(r.k, 0); after.set(r.k, last && last.h === "1" ? last.n : 0); }
      else if (r.h.startsWith("from ")) {
        const from = r.h.slice(5);
        if (!now.has(from)) return false;
        now.set(r.k, now.get(from));
        now.delete(from);
      }
      last = r;
    }
  }
  const odd = [], fresh = [], next = [], moved = [];
  for (const [k, n] of first) {
    const b = now.get(k);
    if (b === n) continue;
    odd.push(n);
    if (b === 0) { fresh.push(n); if (after.get(k)) next.push([n, after.get(k)]); }
    else if (b) moved.push([n, b]);
  }
  ${/* (No row there that the log doesn't know of) */
""}
  if (odd.length && sql.exec("SELECT 1 FROM " + L + " AS L JOIN " + __rowsNow(t.name, t.key, t.cols) + " ON " + __onKey(t.key, t.cols, "L") + " WHERE " + among() + " AND " + among(true) + " LIMIT 1", JSON.stringify(odd), JSON.stringify(fresh.concat(moved.map((m) => m[0])))).toArray().length) return false;
  add("L.n", here, "L.n IN (SELECT MIN(n) FROM " + L + " WHERE t = " + t.i + " GROUP BY k) AND L.h = 1 AND " + among(true) + " AND CASE WHEN " + here + " THEN " + differs("L") + " ELSE 1 END", JSON.stringify(odd));
  if (!odd.length) return true;
  for (const [n, b] of moved) add("B.n", here, "L.n = ?", b, n);
  const alone = new Set(next.map((x) => x[0]));
  add("NULL", "0", among() + " AND " + here, JSON.stringify(fresh.filter((n) => !alone.has(n))));
  ${/* (s for now: the entry right before it) */
""}
  for (const [n, p] of next) add("NULL", "?", "L.n = ? AND " + here, p, n);
  const kept = new Set([...now.values()]);
  sql.exec("INSERT INTO " + A + " (t, h, b, s) SELECT " + t.i + ", 0, value, 0 FROM json_each(?)", JSON.stringify(were.filter((n) => !kept.has(n))));
  ${/* Deleted, and another one inserted with the same key */
""}
  if (!uk) return true;
  const of = (a, list) => __exact(list.map((c) => a + ".c" + t.cols.indexOf(c)));
  const free = (a, where) => sql.exec("SELECT A.n, A.b, " + of(a, uk) + " AS k, " + of(a, t.cols) + " AS v, " + of("P", uk) + " AS p FROM " + A + " AS A LEFT JOIN " + L + " AS L ON L.n = A.b LEFT JOIN " + L + " AS P ON P.n = A.s WHERE A.t = " + t.i + " AND " + where + " AND " + uk.map((c) => a + ".c" + t.cols.indexOf(c) + " IS NOT NULL").join(" AND ")).toArray();
  const lost = new Map(free("L", "A.h = 0").map((r) => [r.k, r]));
  if (lost.size) for (const r of free("A", "A.b IS NULL")) {
    const b = lost.get(r.k);
    if (!b) continue;
    sql.exec("DELETE FROM " + A + " WHERE n = ?", b.n);
    if (b.v === r.v) sql.exec("DELETE FROM " + A + " WHERE n = ?", r.n);
    else sql.exec("UPDATE " + A + " SET b = ?, s = ? WHERE n = ?", b.b, r.p === r.k ? 2 : 0, r.n);
  }
  return true;
}
${/** A table's rows now, as T: its key (k0) and columns as c0, c1, ... */
""}
function __rowsNow(name, key, cols) {
  return "(SELECT " + (key.rid || __q(key.pk[0])) + " AS k0, " + (key.rid ? "" : __keySql(key, (c) => __q(c)) + " AS kx, ") + cols.map((c, i) => __q(c) + " AS c" + i).join(", ") + " FROM " + __q(name) + ") AS T";
}
${/** ... joined to the log's key; by the primary key's index, then exactly */
""}
function __onKey(key, cols, log) {
  return key.rid ? "T.k0 = " + log + ".k" : key.pk.map((p) => { const c = "c" + cols.indexOf(p); return "T." + c + " = " + log + "." + c; }).join(" AND ") + " AND T.kx = " + log + ".k";
}

// ---------- Undo ----------

${/** The rows' restore point of this id, or null (a full copy, or none) */
""}
function __undoPoint(sql, id) {
  const row = __exists(sql, "${list}") ? sql.exec("SELECT * FROM ${list} WHERE id = ?", id).toArray()[0] : null;
  if (!row) return null;
  const o = JSON.parse(row.objects);
  return o[0] && o[0].kind === "rows" ? Object.assign({ log: o[0].copy, after: o[1].copy, seq: JSON.parse(row.seq || "[]") }, o[0]) : null;
}
${/** Work on the whole database with foreign keys off: their actions would
*  delete or change rows saved since (and a DROP TABLE runs them). SQLite
*  switches them only between transactions, so the object's other events
*  wait until they are on again. */
""}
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
  ${/* (A callback that throws would reset the object) */
""}
  const out = await ctx.blockConcurrencyWhile(async () => { try { return { ok: await work() }; } catch (e) { return { error: e }; } });
  if (out.error) throw out.error;
  return out.ok;
}
${/** Undo a run recorded by row. A row that can't go back is left as it is,
*  and the rest done again without it, until everything fits. */
""}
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
  throw new Error("What the script changed and what was saved since refer to each other over more than 100 steps: too many to work out.");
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
  ${/* Foreign keys broken already aren't the undo's */
""}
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
  ${/* W: what happens to each row. act 1: goes, 2: comes back, 3: changed back,
 4: the same, but a column of it was changed again since, 8: deleted
 since, 9: changed or made again since, 0: gone already. k: its rowid
 now, or the one it gets */
""}
  sql.exec("DROP TABLE IF EXISTS " + W);
  sql.exec("CREATE TABLE " + W + " (n INTEGER PRIMARY KEY, t, act, k, " + __slots(__UNDO_COLS).join(", ") + ")");
  const skipped = JSON.stringify([...left.keys()]);
  const live = [];
  for (const t of tables) {
    const k = t.key;
    const slot = (c) => t.cols.indexOf(c);
    const none = () => { report.left += t.rows; report.tables.push({ name: t.name, back: 0, left: t.rows, gone: !k }); };
    if (!k) { none(); continue; }
    if (k.cols.length > __UNDO_COLS) throw new Error("The table " + t.name + " has more than " + __UNDO_COLS + " columns now.");
    const marked = !!t.mark && __marksOn(sql, t.name).includes(t.mark);
    if (!t.uk && t.mark && !marked) throw new Error("NO_RESTORE_POINT: the table " + t.name + " was made again after the script, and its rows have no key of their own to find them by. If a newer script did that, undo that one first; else put it right with a new script.");
    ${/* Its key must still be one: an older table's row and a newer one's with
 the same key are the same row */
""}
    const isKey = !!t.uk && __keysOf(sql, t.name, true).find((x) => x.length === t.uk.length && x.every((c) => t.uk.includes(c)));
    if ((t.uk && !isKey) || (!k.rid && (!t.uk || k.pk.length !== t.uk.length || k.pk.some((c) => !t.uk.includes(c))))) { none(); continue; }
    const both = k.cols.filter((c) => slot(c) >= 0);
    const mine = new Set((p.added.find((a) => a.table === t.name) || { cols: [] }).cols);
    ${/* (A column the app got since counts as untouched at its default) */
""}
    const news = k.cols.filter((c) => slot(c) < 0);
    const d = (c) => "T." + __q(c);
    const k0 = k.rid ? "T." + k.rid : __keySql(k, __ofAlias("T"));
    const gone = "(T." + (k.rid || __q(k.pk[0])) + " IS NULL)";
    const kept = __joined(both.map((c) => __same(d(c), "A.c" + slot(c))), " AND ", "1");
    const same = __joined([kept].concat(news.filter((c) => !mine.has(c)).map((c) => "(" + d(c) + " IS (" + k.defaults[c] + "))")), " AND ", "1");
    const image = k.cols.map((c) => {
      const s = slot(c), now = d(c);
      return s < 0 ? now : "CASE WHEN NOT A.h THEN L.c" + s + " WHEN " + __same(now, "A.c" + s) + " THEN L.c" + s + " ELSE " + now + " END";
    });
    const part = __joined(both.map((c) => "(NOT " + __same("L.c" + slot(c), "A.c" + slot(c)) + " AND NOT " + __same(d(c), "A.c" + slot(c)) + ")"), " OR ", "0");
    ${/* By its key; a row with a NULL in it, or of a table without one, by
 its rowid while the table is the same one, and then only if all of it
 is as the script left it. So too for another row than the one before,
 and one whose key the script changed (the key was free since). */
""}
    const empty = t.uk ? "(" + t.uk.map((c) => "A.c" + slot(c) + " IS NULL").join(" OR ") + ")" : "1";
    const rest = both.filter((c) => !t.uk || !t.uk.includes(c));
    const moved = k.rid && t.uk && !t.uk.includes(k.alias) && rest.length ? "EXISTS (SELECT 1 FROM " + __q(t.name) + " AS X WHERE X." + k.rid + " = A.k AND " + __joined(rest.map((c) => __same("X." + __q(c), "A.c" + slot(c))), " AND ", "1") + ")" : "0";
    const find = (where, on, whole, lost) => sql.exec("INSERT INTO " + W + " (n, t, act, k, " + __slots(k.cols.length).join(", ") + ") SELECT A.n, A.t, CASE WHEN NOT A.h THEN 2 WHEN " + lost + " THEN 9"
      + " WHEN " + gone + " THEN CASE WHEN A.b IS NOT NULL THEN 8 WHEN " + moved + " THEN 9 ELSE 0 END"
      + " WHEN A.b IS NOT NULL THEN CASE WHEN " + whole + " THEN CASE WHEN " + part + " THEN 4 ELSE 3 END ELSE 9 END WHEN " + same + " THEN 1 ELSE 9 END, "
      + "CASE WHEN NOT " + gone + " THEN " + k0 + " WHEN typeof(L.k) = 'integer' THEN L.k END, " + image.join(", ")
      + " FROM " + A + " AS A LEFT JOIN " + L + " AS L ON L.n = A.b LEFT JOIN " + __q(t.name) + " AS T ON A.h AND " + on
      + " WHERE A.t = " + t.i + " AND " + where + " AND A.n NOT IN (SELECT value FROM json_each(?))", skipped);
    ${/* (A deleted row whose key is there again: the constraint tells, as the
 script itself may have put it there) */
""}
    if (t.uk) find("NOT (A.h AND " + empty + ")", t.uk.map((c) => d(c) + " = A.c" + slot(c) + (isKey.on ? isKey.on[isKey.indexOf(c)] : "") + " AND " + __same(d(c), "A.c" + slot(c))).join(" AND "), t.again || (t.numbered && !marked) ? kept : "(A.s = 1 AND " + __joined(t.uk.map((c) => __same("L.c" + slot(c), "A.c" + slot(c))), " AND ") + " OR " + kept + ")", "0");
    if (k.rid) find(t.uk ? "A.h AND " + empty : "1", "T." + k.rid + " = A.k", same, t.uk && !marked ? "1" : "0");
    ${/* Rows deleted and inserted don't tell which is which (one can be the
 other's copy, under another key): when one can't come back, they stay */
""}
    if (num("SELECT COUNT(*) AS n FROM " + A + " WHERE t = ? AND b IS NOT NULL AND s != 1 AND n NOT IN (SELECT n FROM " + W + " WHERE act IN (2, 3, 4))", t.i)) sql.exec("UPDATE " + W + " SET act = 9 WHERE t = ? AND (act = 1 OR (act = 3 AND n IN (SELECT n FROM " + A + " WHERE s = 0)))", t.i);
    live.push({ t, k, both });
  }
  for (const { t, k } of live) {
    const rows = "SELECT k FROM " + W + " WHERE t = " + t.i + " AND act IN (1, 3, 4)";
    if (k.rid) sql.exec("DELETE FROM " + __q(t.name) + " WHERE " + k.rid + " IN (" + rows + ")");
    else {
      const pk = k.pk.map((c) => "A.c" + t.cols.indexOf(c)).join(", ");
      sql.exec("DELETE FROM " + __q(t.name) + " WHERE (" + k.pk.map(__q).join(", ") + ") IN (SELECT " + pk + " FROM " + W + " AS W JOIN " + A + " AS A ON A.n = W.n WHERE W.t = " + t.i + " AND W.act IN (1, 3, 4)) AND " + __keySql(k, (c) => __q(c)) + " IN (" + rows + ")");
    }
  }
  ${/* What the script added to the schema, unless something newer uses it */
""}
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
  for (const { t, k, both } of live) {
    const at = (c) => "c" + k.cols.indexOf(c);
    ${/* The rowid each one gets: its number, else the one it had before (a
 rowid that the script changed goes back too), else a free one */
""}
    if (k.rid && k.alias && both.includes(k.alias)) sql.exec("UPDATE " + W + " SET k = " + at(k.alias) + " WHERE t = " + t.i + " AND act IN (2, 3, 4) AND k IS NOT " + at(k.alias));
    else if (k.rid) {
      const ours = " WHERE t = " + t.i + " AND act IN (2, 3, 4)";
      sql.exec("UPDATE " + W + " SET k = B.k FROM (SELECT A.n, A.k AS was, L.k FROM " + A + " AS A JOIN " + L + " AS L ON L.n = A.b WHERE A.t = " + t.i + " AND A.h AND A.k IS NOT L.k) AS B WHERE B.n = " + W + ".n AND " + W + ".act IN (3, 4) AND " + W + ".k = B.was");
      const turn = "n + (act = 2) * 1000000000";
      const top = "(SELECT MAX(COALESCE((SELECT MAX(" + k.rid + ") FROM " + __q(t.name) + "), 0), COALESCE((SELECT MAX(k) FROM " + W + " WHERE t = " + t.i + "), 0)))";
      sql.exec("UPDATE " + W + " SET k = " + top + " + n" + ours + " AND (k IS NULL OR k IN (SELECT " + k.rid + " FROM " + __q(t.name) + ") OR " + turn + " NOT IN (SELECT MIN(" + turn + ") FROM " + W + ours + " GROUP BY k))");
    }
    const put = (acts, cols) => {
      const rid = k.rid && !(k.alias && cols.includes(k.alias));
      ${/* (OR ABORT: also when the table says ON CONFLICT REPLACE, which would
 take a newer row away) */
""}
      const into = "INSERT OR ABORT INTO " + __q(t.name) + " (" + (rid ? [k.rid] : []).concat(cols.map(__q)).join(", ") + ") SELECT " + (rid ? ["k"] : []).concat(cols.map(at)).join(", ") + " FROM " + W + " WHERE t = " + t.i + " AND act IN (" + acts + ")";
      try { sql.exec(into); return false; } catch (e) { if (!/constraint|mismatch|cannot store/i.test(String(e && e.message))) throw e; }
      ${/* One by one, to see which */
""}
      const before = left.size;
      for (const r of sql.exec("SELECT n FROM " + W + " WHERE t = " + t.i + " AND act IN (" + acts + ") ORDER BY n").toArray()) {
        try { sql.exec(into + " AND n = ?", r.n); } catch (e) { left.set(Number(r.n), t.i); }
      }
      return left.size > before;
    };
    const no = [put("3, 4", k.cols), put("2", both)];
    if (no.some(Boolean)) return null;
  }
  ${/* Columns: after the rows, so a column that stays does no harm */
""}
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
  ${/* Foreign keys: a row without its parent now stays as it was; so does a
 parent that newer rows refer to */
""}
  let again = false, stuck = false;
  for (const n of children) {
    if (dropped.has(n)) continue;
    for (const v of broken(n)) {
      if (was.has(v.id)) continue;
      const parent = [...dropped].find((x) => x.toLowerCase() === String(v.parent).toLowerCase());
      if (parent) { keep.add(parent); again = true; continue; }
      const child = live.find((x) => x.t.name === n);
      const add = (t, rows) => { for (const r of rows) { left.set(Number(r.n), t.i); again = true; } return rows.length > 0; };
      if (child && v.r !== null && add(child.t, sql.exec("SELECT n FROM " + W + " WHERE t = ? AND act IN (2, 3, 4) AND k = CAST(? AS INTEGER)", child.t.i, v.r).toArray())) continue;
      const up = live.find((x) => x.t.name.toLowerCase() === String(v.parent).toLowerCase());
      if (up) {
        const fk = sql.exec("PRAGMA foreign_key_list(" + __q(n) + ")").toArray().filter((f) => Number(f.id) === Number(v.fk)).sort((a, b) => a.seq - b.seq);
        const pk = sql.exec("PRAGMA table_xinfo(" + __q(up.t.name) + ")").toArray().filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk).map((c) => String(c.name));
        const on = fk.map((f, i) => "A.c" + up.t.cols.findIndex((c) => c.toLowerCase() === String(f.to === null ? pk[i] : f.to).toLowerCase()) + " = C." + __q(f.from));
        const ck = __keyOf(sql, n);
        if (!on.some((x) => x.startsWith("A.c-1")) && add(up.t, sql.exec("SELECT DISTINCT W.n FROM " + W + " AS W JOIN " + A + " AS A ON A.n = W.n JOIN " + __q(n) + " AS C ON " + on.join(" AND ") + " WHERE W.t = " + up.t.i + " AND W.act IN (1, 3, 4)" + (v.r !== null && ck && ck.rid ? " AND C." + ck.rid + " = CAST(? AS INTEGER)" : ""), ...(v.r !== null && ck && ck.rid ? [v.r] : [])).toArray())) continue;
      }
      if (child && v.r === null && add(child.t, sql.exec("SELECT n FROM " + W + " WHERE t = ? AND act IN (2, 3, 4)", child.t.i).toArray())) continue;
      stuck = true;
    }
  }
  if (again) return null;
  if (stuck) throw new Error("Rows saved after the script depend on what it changed.");
  const gone = (o) => dropped.has(o.tbl_name) && !sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", o.tbl_name).toArray().length;
  for (const o of triggers) if (!gone(o)) sql.exec(o.sql);
  ${/* AUTOINCREMENT goes on from where it was, unless it was used since (and
 the rows put back above don't count) */
""}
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
    const back = num("SELECT COUNT(*) AS n FROM " + W + " WHERE t = ? AND act IN (1, 2, 3)", t.i);
    const not = num("SELECT COUNT(*) AS n FROM " + W + " WHERE t = ? AND act IN (4, 8, 9)", t.i) + [...left.values()].filter((i) => i === t.i).length;
    report.back += back;
    report.left += not;
    const e = { name: t.name, back, left: not };
    ${/* Which, by a key of one column, when it reads as an id (it goes into a
 sentence) */
""}
    if (not && t.uk && t.uk.length === 1) e.ids = sql.exec("SELECT CAST(CASE WHEN A.h THEN A.c" + t.cols.indexOf(t.uk[0]) + " ELSE L.c" + t.cols.indexOf(t.uk[0]) + " END AS TEXT) AS k FROM " + A + " AS A LEFT JOIN " + L + " AS L ON L.n = A.b LEFT JOIN " + W + " AS W ON W.n = A.n WHERE A.t = ? AND (W.act IN (4, 8, 9) OR A.n IN (SELECT value FROM json_each(?))) ORDER BY A.n LIMIT 5", t.i, skipped).toArray().map((r) => String(r.k)).filter((x) => /^[\w-]{1,40}$/.test(x));
    report.tables.push(e);
  }
  sql.exec("DROP TABLE " + W);
  return report;
}
`;

// src/capabilities/files/image-types.ts
var IMAGE_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  avif: "image/avif"
};
var IMAGE_EXTS = Object.keys(IMAGE_TYPES);
var IMAGE_EXTS_LABEL = IMAGE_EXTS.map((e) => "." + e).join("/");
var BINARY_TYPES = {
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4"
};
var BINARY_EXTS_LABEL = Object.keys(BINARY_TYPES).map((e) => "." + e).join("/");

// src/capabilities/hosting/app-runtime.ts
var RUNTIME_VERSION = "r35";
var CACHES_MODULE = "__openpolsia_caches.js";
var CACHE_BINDING = "__CACHE";
var DB_BYTES_HEADER = "x-openpolsia-db-bytes";
var IMPORT_MARK_TABLE = "_openpolsia_import";
var SERVED_MARK_TABLE = "_openpolsia_served";
var USAGE_HEADER = "x-openpolsia-usage";
var FILE_OPS_PER_REQUEST = 100;
var ROWS_PER_SECOND = 5e4;
var ROWS_REPORT_AT = 5e4;
var OP_HEADER = "x-openpolsia-op";
var LOG_HEADER = "x-openpolsia-log";
var EXC_HEADER = "x-openpolsia-exception";
var TIMING_HEADER = "x-openpolsia-timing";
var SIGNUP_HEADER = "x-openpolsia-signup";
var QUERY_MAX_ROWS = 200;
var QUERY_MAX_BYTES = 64 * 1024;
var SIGNUPS_TABLE_SQL = "CREATE TABLE IF NOT EXISTS signups (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, message TEXT, fields TEXT NOT NULL DEFAULT '{}', page TEXT, ref TEXT, created_at TEXT NOT NULL)";
var LOG_CAPTURE_JS = `const __LOG = { line: 2000, lines: 200, chars: 64000, header: 16000 };
const __pending = [];
let __pendingChars = 0, __dropped = 0;
function __wf(s) { s = String(s); return typeof s.toWellFormed === "function" ? s.toWellFormed() : s; }
function __str(v) {
  try {
    if (typeof v === "string") return v;
    if (v instanceof Error) {
      const head = (v.name || "Error") + ": " + v.message;
      const stack = v.stack ? String(v.stack) : "";
      return stack.includes(v.message) ? stack : head + (stack ? "\\n" + stack : "");
    }
    if (v === undefined) return "undefined";
    if (typeof v === "function") return "[function " + (v.name || "anonymous") + "]";
    if (typeof v === "bigint") return v + "n";
    if (typeof v !== "object" || v === null) return String(v);
    if (typeof Request !== "undefined" && v instanceof Request) return "Request " + v.method + " " + v.url;
    if (typeof Response !== "undefined" && v instanceof Response) return "Response " + v.status;
    const seen = new WeakSet();
    const out = JSON.stringify(v, function (k, x) {
      if (typeof x === "bigint") return x + "n";
      if (x instanceof Error) return { name: x.name, message: x.message, stack: x.stack };
      if (x && typeof x === "object") { if (seen.has(x)) return "[circular]"; seen.add(x); }
      return x;
    });
    return out === undefined ? String(v) : out;
  } catch (e) {
    try { return String(v); } catch (e2) { return "[unprintable]"; }
  }
}
function __push(level, text) {
  text = String(text);
  if (text.length > __LOG.line) text = text.slice(0, __LOG.line) + "... (" + text.length + " characters)";
  __pending.push({ t: Date.now(), l: level, m: text });
  __pendingChars += text.length;
  while (__pending.length > __LOG.lines || __pendingChars > __LOG.chars) {
    __pendingChars -= __pending.shift().m.length;
    __dropped++;
  }
}
for (const level of ["debug", "log", "info", "warn", "error"]) {
  const orig = console[level];
  try {
    console[level] = function () {
      try {
        const parts = [];
        for (let i = 0; i < arguments.length; i++) parts.push(__str(arguments[i]));
        __push(level, parts.join(" "));
      } catch (e) {}
      if (typeof orig === "function") { try { return orig.apply(console, arguments); } catch (e) {} }
    };
  } catch (e) {}
}
try {
  if (typeof addEventListener === "function") addEventListener("unhandledrejection", function (ev) {
    try { __push("exception", "Unhandled promise rejection: " + __str(ev && ev.reason)); } catch (e) {}
  });
} catch (e) {}
function __enc(line) {
  try { return encodeURIComponent(JSON.stringify({ t: line.t, l: line.l, m: __wf(line.m) })); } catch (e) { return ""; }
}
function __takeLogs() {
  if (!__pending.length && !__dropped) return null;
  // Exceptions go first, so they fit in this response's budget
  if (__pending.some(function (l) { return l.l === "exception"; })) {
    const exc = __pending.filter(function (l) { return l.l === "exception"; });
    const rest = __pending.filter(function (l) { return l.l !== "exception"; });
    __pending.length = 0;
    for (const l of exc.concat(rest)) __pending.push(l);
  }
  const parts = [];
  let size = 6;
  if (__dropped) {
    parts.push(__enc({ t: Date.now(), l: "warn", m: __dropped + " log lines were dropped (too many at once)." }));
    __dropped = 0;
  }
  while (__pending.length) {
    const line = __pending[0];
    let enc = __enc(line);
    if (enc.length > __LOG.header / 2) enc = __enc({ t: line.t, l: line.l, m: line.m.slice(0, 300) + "... (cut: too long for one response)" });
    if (parts.length && size + enc.length + 3 > __LOG.header) break;
    __pending.shift();
    __pendingChars -= line.m.length;
    if (enc) { parts.push(enc); size += enc.length + 3; }
  }
  return parts.length ? "%5B" + parts.join("%2C") + "%5D" : null;
}
function __attachLogs(res) {
  try {
    res.headers.delete("${LOG_HEADER}");
    res.headers.delete("${EXC_HEADER}");
    const logs = __takeLogs();
    if (logs) res.headers.set("${LOG_HEADER}", logs);
  } catch (e) {}
  return res;
}
function __withLogs(res) {
  try {
    if (!(res instanceof Response) || res.webSocket || res.status === 101) return res;
    return __attachLogs(new Response(res.body, res));
  } catch (e) {
    return res;
  }
}
function __crash(e) {
  let text = "Error";
  try { text = __str(e); } catch (x) {}
  if (text.length > 4000) text = text.slice(0, 4000) + "... (" + text.length + " characters)";
  try { __push("exception", text); } catch (x) {}
  const res = new Response("This app ran into an error.", { status: 500, headers: { "content-type": "text/plain;charset=utf-8" } });
  __attachLogs(res);
  try { res.headers.set("${EXC_HEADER}", encodeURIComponent(__wf(text))); } catch (x) { res.headers.set("${EXC_HEADER}", "Error"); }
  return res;
}
`;
var SCHEDULED_OP = "scheduled";
var NO_SCHEDULED_HANDLER = "This app has crons but no scheduled handler: export default { async scheduled(event, env, ctx) { ... } }, or a method async scheduled(event) { ... } in class App.";
var SCHEDULED_JS = `function __cronDuration(ms) {
  return ms >= 120000 ? Math.round(ms / 6000) / 10 + " minutes" : Math.round(ms) / 1000 + " seconds";
}
/** Whether \`p\` is still running after \`ms\` (true) or ended (false),
 *  checked by the clock at least every second, so it ends on time. */
function __cronLate(p, ms) {
  const end = Date.now() + ms;
  return new Promise((resolve) => {
    let timer = null;
    const tick = () => {
      if (Date.now() >= end) return resolve(true);
      timer = setTimeout(tick, Math.min(1000, Math.max(1, end - Date.now())));
    };
    const done = () => { if (timer) clearTimeout(timer); resolve(false); };
    Promise.resolve(p).then(done, done);
    tick();
  });
}
async function __scheduled(request, call) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const event = { type: "scheduled", name: String(body.name || ""), cron: String(body.cron || ""), scheduledTime: Number(body.scheduledTime) || Date.now(), noRetry: function () {} };
  const limit = Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : 0;
  let out;
  if (typeof call !== "function") out = { ok: false, error: ${JSON.stringify(NO_SCHEDULED_HANDLER)}, noHandler: true };
  else {
    const pending = [];
    let error = null;
    let closed = false;
    const waitUntil = function (p) { if (!closed) pending.push(Promise.resolve(p)); };
    const work = (async () => {
      try {
        await call(event, waitUntil);
        while (pending.length) {
          for (const r of await Promise.allSettled(pending.splice(0))) if (r.status === "rejected") throw r.reason;
        }
      } catch (e) {
        error = e;
      }
    })();
    const late = limit ? await __cronLate(work, limit) : (await work, false);
    closed = true;
    if (late) {
      out = { ok: false, late: true, error: "Stopped after " + __cronDuration(limit) + " (the limit of one cron run)." };
    } else if (error) {
      let text = "Error";
      try { text = __str(error); } catch (x) {}
      if (text.length > 4000) text = text.slice(0, 4000) + "... (" + text.length + " characters)";
      try { __push("exception", text); } catch (x) {}
      out = { ok: false, error: __wf(text).slice(0, 3000) };
    } else out = { ok: true };
  }
  return __attachLogs(new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } }));
}
`;
var SCRIPT_OP = "script";
var RESTORE_OP = "restore";
var SCRIPT_RESULT_ROWS = 20;
var BACKUP_LIST_TABLE = "_openpolsia_backups";
var BACKUP_TABLE_PREFIX = "_openpolsia_backup_";
var SCRIPT_OPS_JS = `function __q(name) { return '"' + String(name).replace(/"/g, '""') + '"'; }
function __userObjects(sql) {
  return sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' AND substr(name, 1, 12) != '_openpolsia_' AND substr(tbl_name, 1, 12) != '_openpolsia_' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid").toArray();
}
function __exists(sql, name) {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
}
${/** Tables a virtual table keeps its data in (fts5's _data, _idx, ...):
*  made and dropped with it, never written or dropped by themselves */
""}
function __shadows(sql) {
  const out = new Set();
  try { for (const r of sql.exec("PRAGMA table_list").toArray()) if (r.type === "shadow") out.add(String(r.name)); } catch (e) {}
  return out;
}
const __VTABLE = /^\\s*CREATE\\s+VIRTUAL\\s+TABLE\\s/i;
function __changes(sql) {
  try { return Number(sql.exec("SELECT total_changes() AS n").toArray()[0].n); } catch (e) { return null; }
}
function __mb(n) { return (Math.round((n / 1048576) * 10) / 10) + " MB"; }
function __dropBackup(sql, row) {
  let objs = [];
  try { objs = JSON.parse(row.objects); } catch (e) {}
  for (const o of objs) if (o.copy) sql.exec("DROP TABLE IF EXISTS " + __q(o.copy));
  sql.exec("DELETE FROM ${BACKUP_LIST_TABLE} WHERE id = ?", row.id);
}
${/** The stored columns of a table (generated columns left out: they can't
*  be inserted and are computed again; a virtual table's hidden ones too). */
""}
function __columns(sql, table) {
  try {
    return sql.exec("PRAGMA table_xinfo(" + __q(table) + ")").toArray().filter((c) => !(Number(c.hidden) >= 1)).map((c) => String(c.name));
  } catch (e) {
    return sql.exec("SELECT * FROM " + __q(table) + " LIMIT 0").columnNames || [];
  }
}
${/** `from`: a SELECT to measure instead of the table */
""}
function __dataBytes(sql, table, cols, from) {
  if (!cols.length) return 0;
  ${/* A sum per 20 columns: SQLite refuses an expression nested over 100 deep
 here, and every + is a level */
""}
  const sums = [];
  for (let i = 0; i < cols.length; i += 20) sums.push("COALESCE(SUM(" + cols.slice(i, i + 20).map((c) => "COALESCE(length(CAST(" + __q(c) + " AS BLOB)), 0)").join(" + ") + "), 0) AS b" + i);
  const r = sql.exec("SELECT COUNT(*) AS n, " + sums.join(", ") + " FROM " + (from ? "(" + from + ")" : __q(table))).toArray()[0];
  let bytes = Number(r.n) * 16;
  for (const k in r) if (k !== "n") bytes += Number(r[k]);
  return bytes;
}
function __count(sql, table) {
  return Number(sql.exec("SELECT COUNT(*) AS n FROM " + __q(table)).toArray()[0].n);
}
${/** Before a run: the list of restore points, without the ones that are too
*  many or too old now, nor tables of points no longer listed */
""}
function __pruneBackups(sql, b) {
  sql.exec("CREATE TABLE IF NOT EXISTS ${BACKUP_LIST_TABLE} (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, objects TEXT NOT NULL, seq TEXT NOT NULL)");
  const old = sql.exec("SELECT id, objects, created_at FROM ${BACKUP_LIST_TABLE} ORDER BY created_at DESC").toArray();
  old.forEach((row, i) => { if (i >= b.keep - 1 || Date.parse(row.created_at) < b.now - b.maxAgeMs) __dropBackup(sql, row); });
  const listed = new Set(sql.exec("SELECT objects FROM ${BACKUP_LIST_TABLE}").toArray().flatMap((r) => { try { return JSON.parse(r.objects).map((o) => o.copy); } catch (e) { return []; } }));
  for (const t of sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, ${BACKUP_TABLE_PREFIX.length}) = '${BACKUP_TABLE_PREFIX}'").toArray()) if (!listed.has(t.name)) sql.exec("DROP TABLE " + __q(t.name));
  const ids = sql.exec("SELECT id FROM ${BACKUP_LIST_TABLE}").toArray().map((r) => __KEPT + r.id + "_");
  for (const t of sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, " + __KEPT.length + ") = ?", __KEPT).toArray()) if (!ids.some((x) => t.name.startsWith(x))) sql.exec("DROP TRIGGER " + __q(t.name));
}
${/** A full copy. objs, seq: the schema and counters before the script; from:
*  a SELECT of a table's rows before it (null: as they are); why: the
*  reason the rows aren't recorded one by one. */
""}
function __backup(sql, b, { objs, seq, why, from }) {
  const no = (text) => new Error("NO_BACKUP: " + (why ? why + ", so its undo needs a full copy of the data: " : "") + text);
  if (objs.some((o) => /^\\s*CREATE\\s+VIRTUAL\\s+TABLE/i.test(o.sql))) throw no("this database has a virtual table (full-text search), which a restore point can't hold.");
  let bytes = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    if (!o.cols) {
      const key = __keyOf(sql, o.name);
      o.cols = key ? key.cols : __columns(sql, o.name);
      if (key && key.rid) o.rid = key.rid;
      o.marks = __marksOn(sql, o.name);
    }
    ${/* (A result has at most 100 columns, the rowid too; no mark then, as the
 rows get new ones) */
""}
    if (!o.rid || o.cols.length > 99) { o.rid = null; o.marks = []; }
    bytes += __dataBytes(sql, o.name, o.cols, from && from(o));
  }
  if (bytes > b.maxBytes) throw no("the data is about " + __mb(bytes) + "; restore points are made up to " + __mb(b.maxBytes) + ".");
  let size = 0;
  try { size = sql.databaseSize; } catch (e) {}
  if (b.dbLimit && size + bytes > b.dbLimit) throw no("the database is " + __mb(size) + "; a restore point of " + __mb(bytes) + " would take it past its limit of " + __mb(b.dbLimit) + ".");
  let i = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    o.copy = "${BACKUP_TABLE_PREFIX}" + b.id + "_" + i++;
    const cols = o.cols.map(__q).join(", ");
    ${/* (With the rowids: the rows of an older run are found by them in a
 table without a key) */
""}
    if (o.rid) {
      sql.exec("CREATE TABLE " + __q(o.copy) + " (" + cols + ")");
      sql.exec("INSERT INTO " + __q(o.copy) + " (" + o.rid + ", " + cols + ") " + ((from && from(o)) || "SELECT " + o.rid + ", " + cols + " FROM " + __q(o.name)));
    } else sql.exec("CREATE TABLE " + __q(o.copy) + " AS " + ((from && from(o)) || "SELECT " + (cols || "*") + " FROM " + __q(o.name)));
    o.rows = __count(sql, o.copy);
  }
  sql.exec("INSERT INTO ${BACKUP_LIST_TABLE} (id, created_at, objects, seq) VALUES (?, ?, ?, ?)", b.id, new Date(b.now).toISOString(), JSON.stringify(objs), JSON.stringify(seq));
  return { id: b.id, tables: i, bytes };
}
const __TOUCHED = "The script changed or removed restore points (_openpolsia_* tables). Leave them alone; nothing was changed.";
${/** The restore points as they are now: each copy and its row count. */
""}
function __backupState(sql) {
  if (!__exists(sql, "${BACKUP_LIST_TABLE}")) return [];
  const out = [];
  for (const row of sql.exec("SELECT id, objects FROM ${BACKUP_LIST_TABLE} ORDER BY id").toArray()) {
    let objs = [];
    try { objs = JSON.parse(row.objects); } catch (e) {}
    for (const o of objs) if (o.copy) out.push(row.id + ":" + o.copy + ":" + (__exists(sql, o.copy) ? __count(sql, o.copy) : "gone"));
  }
  return out;
}
${/** After a script, in its transaction: the restore points are unchanged
*  (else it throws, and the whole run rolls back). */
""}
function __checkBackups(sql, before) {
  const now = __backupState(sql);
  if (now.length !== before.length || now.some((x, i) => x !== before[i])) {
    throw new Error(__TOUCHED);
  }
}
function __restore(sql, id) {
  const row = __exists(sql, "${BACKUP_LIST_TABLE}") ? sql.exec("SELECT * FROM ${BACKUP_LIST_TABLE} WHERE id = ?", id).toArray()[0] : null;
  if (!row) throw new Error("NO_RESTORE_POINT: this restore point doesn't exist anymore (a newer script run or its age replaced it).");
  const objs = JSON.parse(row.objects);
  for (const o of objs) if (o.copy && !__exists(sql, o.copy)) throw new Error("NO_RESTORE_POINT: a part of this restore point is missing.");
  const now = __userObjects(sql);
  for (const o of now) if (o.type === "trigger") sql.exec("DROP TRIGGER IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "view") sql.exec("DROP VIEW IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "table") sql.exec("DROP TABLE IF EXISTS " + __q(o.name));
  let rows = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    sql.exec(o.sql);
    const cols = (o.rid ? [o.rid] : []).concat((o.cols || []).map(__q)).join(", ");
    sql.exec(cols ? "INSERT INTO " + __q(o.name) + " (" + cols + ") SELECT " + cols + " FROM " + __q(o.copy) : "INSERT INTO " + __q(o.name) + " SELECT * FROM " + __q(o.copy));
    rows += __count(sql, o.name);
  }
  for (const o of objs) if (o.type !== "table") sql.exec(o.sql);
  for (const o of objs) for (const m of o.marks || []) __keepMark(sql, m, o.name);
  try {
    if (__exists(sql, "sqlite_sequence")) {
      sql.exec("DELETE FROM sqlite_sequence");
      for (const s of JSON.parse(row.seq || "[]")) sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", s.name, s.seq);
    }
  } catch (e) {}
  return { tables: objs.filter((o) => o.type === "table").length, rows };
}
function __lastRows(cur, out) {
  const rows = [];
  let bytes = 0;
  try {
    out.columns = cur.columnNames || [];
    for (const row of cur) {
      const r = {};
      for (const k of Object.keys(row)) r[k] = cell(row[k]);
      const size = JSON.stringify(r).length;
      if (rows.length >= ${SCRIPT_RESULT_ROWS} || bytes + size > 8000) { out.rowsTruncated = true; break; }
      rows.push(r);
      bytes += size;
    }
  } catch (e) {}
  if (rows.length) out.rows = rows;
}
function __markScriptWrite(sql) {
  try { if (__exists(sql, "${IMPORT_MARK_TABLE}")) sql.exec("UPDATE ${IMPORT_MARK_TABLE} SET dirty = 1 WHERE id = 1"); } catch (e) {}
}
${rowUndoSource(BACKUP_LIST_TABLE, BACKUP_TABLE_PREFIX)}
${/** raw: the object's own ctx (ctx has only the unguarded storage) */
""}
async function __scriptOp(ctx, env, op, request, raw) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const sql = ctx.storage.sql;
  const out = { ok: false, rowsChanged: 0 };
  ${/* The run's undo (null: none, as on preview), and the script's db.exec */
""}
  let undo = null;
  const exec = (q, ...b) => (undo ? __undoExec(sql, undo, q, b) : sql.exec(q, ...b));
  ${/* Rows changed by the script itself, not by its undo */
""}
  const changed = (before, after) => after - before - (undo ? __undoOwn(sql, undo) : 0);
  const start = () => { if (body.backup) undo = __undoStart(sql, body.backup); else undo = null; return undo ? undo.points : __backupState(sql); };
  const end = (points) => { if (undo) out.backup = __undoDone(sql, undo); else __checkBackups(sql, points); };
  try {
    if (op === "${RESTORE_OP}") {
      const point = __undoPoint(sql, String(body.backup || ""));
      out.restored = await __withoutKeys(ctx.storage, raw, (on) => point ? __undoRows(ctx.storage, point, on) : ctx.storage.transactionSync(() => __restore(sql, String(body.backup || ""))));
      out.ok = true;
    } else if (body.kind === "sql") {
      const statements = Array.isArray(body.statements) ? body.statements.map(String) : [];
      ctx.storage.transactionSync(() => {
        const points = start();
        const before = __changes(sql);
        let written = 0;
        statements.forEach((s, i) => {
          const cur = exec(s);
          if (i === statements.length - 1) __lastRows(cur, out);
          else cur.toArray();
          written += Number(cur.rowsWritten) || 0;
        });
        const after = __changes(sql);
        out.rowsChanged = before === null || after === null ? written : changed(before, after);
        end(points);
        out.statements = statements.length;
      });
      out.ok = true;
    } else if (body.kind === "js") {
      const fn = __script && __script.default;
      if (typeof fn !== "function") throw new Error("The script must export a function: export default async function (db, env) { ... }");
      if (typeof ctx.storage.transaction !== "function") throw new Error("Transactions aren't available for this database.");
      await ctx.storage.transaction(async () => {
        const points = start();
        const before = __changes(sql);
        const db = new Proxy(sql, { get(t, p) { return p === "exec" ? exec : Reflect.get(t, p, t); } });
        const value = await fn(db, env);
        const after = __changes(sql);
        out.rowsChanged = before === null || after === null ? 0 : changed(before, after);
        end(points);
        if (value !== undefined) {
          let text = __str(value);
          if (text.length > 4000) text = text.slice(0, 4000) + "...";
          out.value = text;
        }
      });
      out.ok = true;
    } else throw new Error("Unknown script kind.");
    ${/* An imported object changed by a script or a restore: a new import
 asks for replace (do-import.ts) */
""}
    if (op === "${RESTORE_OP}" || out.rowsChanged !== 0) __markScriptWrite(sql);
  } catch (e) {
    out.ok = false;
    out.rowsChanged = 0;
    delete out.backup;
    delete out.rows;
    delete out.columns;
    delete out.value;
    let text = "Error";
    try { text = __str(e); } catch (x) {}
    out.error = text.slice(0, 3000);
    try { __push("error", "Script failed (rolled back): " + text.slice(0, 1500)); } catch (x) {}
  }
  try { __undoEnd(sql, undo); } catch (e) {}
  return json(out);
}
`;
var MOVE_EXPORT_OP = "export";
var MOVE_IMPORT_OP = "import";
var MOVE_COUNTS_OP = "counts";
var MOVE_OPS_JS = `const __MOVE_ROWS = 500;
function __b64e(buf) { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); }
function __b64d(s) { const b = atob(String(s)); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function __cellOut(v) { return v instanceof ArrayBuffer ? { $b: __b64e(v) } : ArrayBuffer.isView(v) ? { $b: __b64e(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v; }
function __cellIn(v) { return v && typeof v === "object" && typeof v.$b === "string" ? __b64d(v.$b).buffer : v; }
function __encVal(v, key, seen) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : { $n: String(v) };
  if (v === undefined) return { $u: 1 };
  if (typeof v === "bigint") return { $i: v.toString() };
  if (typeof v !== "object") throw new Error("NO_MOVE: the key " + JSON.stringify(key).slice(0, 80) + " holds a " + typeof v + ", which can't be copied.");
  if (seen.has(v)) throw new Error("NO_MOVE: the key " + JSON.stringify(key).slice(0, 80) + " holds a value that refers to itself, which can't be copied.");
  seen.add(v);
  try {
    if (v instanceof Date) return { $d: v.getTime() };
    if (v instanceof ArrayBuffer) return { $b: __b64e(v) };
    if (ArrayBuffer.isView(v)) return { $t: v.constructor.name, $b: __b64e(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) };
    if (v instanceof RegExp) return { $r: [v.source, v.flags] };
    if (Array.isArray(v)) return v.map((x) => __encVal(x, key, seen));
    if (v instanceof Map) return { $m: [...v].map(([k, x]) => [__encVal(k, key, seen), __encVal(x, key, seen)]) };
    if (v instanceof Set) return { $s: [...v].map((x) => __encVal(x, key, seen)) };
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error("NO_MOVE: the key " + JSON.stringify(key).slice(0, 80) + " holds a " + ((v.constructor && v.constructor.name) || "class instance") + ", which can't be copied.");
    const o = {};
    for (const k of Object.keys(v)) o[k] = __encVal(v[k], key, seen);
    return { $o: o };
  } finally { seen.delete(v); }
}
function __decVal(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(__decVal);
  if ("$o" in v) {
    // A plain object, also without a prototype's setter for "__proto__"
    const o = {};
    for (const k of Object.keys(v.$o)) {
      if (k === "__proto__") Object.defineProperty(o, k, { value: __decVal(v.$o[k]), enumerable: true, writable: true, configurable: true });
      else o[k] = __decVal(v.$o[k]);
    }
    return o;
  }
  if ("$n" in v) return Number(v.$n);
  if ("$u" in v) return undefined;
  if ("$i" in v) return BigInt(v.$i);
  if ("$d" in v) return new Date(v.$d);
  if ("$t" in v) {
    // Only the typed arrays' own constructors (never any global by name)
    const b = __b64d(v.$b).buffer;
    const t = String(v.$t);
    if (!__TYPED.has(t) || t === "DataView") return new DataView(b);
    return new globalThis[t](b);
  }
  if ("$b" in v) return __b64d(v.$b).buffer;
  if ("$r" in v) return new RegExp(v.$r[0], v.$r[1]);
  if ("$m" in v) return new Map(v.$m.map(([k, x]) => [__decVal(k), __decVal(x)]));
  if ("$s" in v) return new Set(v.$s.map(__decVal));
  return v;
}
/** One CREATE statement of an import (its source may be another party's
 *  worker, do-import.ts): it has to make exactly one schema object, of its
 *  type (and name, when given), change no rows (total_changes(): an INSERT
 *  or UPDATE after it), and a table has to be empty (a table made from a
 *  query), and every object there before is still there (no DROP or
 *  RENAME after it). Not the cursor's rowsWritten: workerd counts the
 *  schema's own rows there (CREATE TABLE 3, an index one per row); it is
 *  returned, as the work it was (an index over the rows). Else it throws,
 *  and the phase's transaction is rolled back. A full-text table (fts5, a
 *  virtual table) also makes its shadow tables, and fts5 writes their
 *  first rows: those rows and nothing else. */
function __createOne(sql, stmt, type, name) {
  const key = (o) => o.type + ":" + o.name;
  const all = () => new Set(sql.exec("SELECT type, name FROM sqlite_master").toArray().map(key));
  const virtual = type === "table" && __VTABLE.test(String(stmt));
  const what = "the " + type + " " + JSON.stringify(String(name || "")).slice(0, 60);
  if (virtual && !/^\\s*CREATE\\s+VIRTUAL\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|\\x60[^\\x60]*\\x60|\\[[^\\]]*\\]|[^\\s("'\\x60\\[]+)\\s+USING\\s+fts5\\s*\\(/i.test(String(stmt))) throw new Error("NO_MOVE: " + what + " is a virtual table: only full-text tables (fts5) are made.");
  const had = all();
  const before = new Set(__userObjects(sql).map(key));
  const tc = __changes(sql);
  const cur = sql.exec(String(stmt));
  try { cur.toArray(); } catch (e) {}
  let written = 0;
  try { written = Number(cur.rowsWritten) || 0; } catch (e) {}
  const after = __changes(sql);
  let made = __userObjects(sql).filter((o) => !before.has(key(o)));
  const now = all();
  // fts5's own rows in its new shadow tables (its config)
  let own = 0;
  if (virtual) {
    const sh = __shadows(sql);
    const shadow = made.filter((o) => o.type === "table" && sh.has(o.name) && o.name.startsWith(String(name) + "_"));
    for (const o of shadow) own += __count(sql, o.name);
    made = made.filter((o) => !shadow.includes(o));
  }
  if (tc !== null && after !== null && after - tc !== own) throw new Error("NO_MOVE: " + what + " writes rows: only CREATE statements are copied.");
  if ([...had].some((k) => !now.has(k))) throw new Error("NO_MOVE: " + what + " removes or renames another schema object: only CREATE statements are copied.");
  if (made.length !== 1 || made[0].type !== type || (typeof name === "string" && made[0].name !== name)) throw new Error("NO_MOVE: " + what + " isn't one CREATE " + type.toUpperCase() + " statement that makes just itself.");
  if (type === "table" && sql.exec("SELECT 1 FROM " + __q(made[0].name) + " LIMIT 1").toArray().length) throw new Error("NO_MOVE: " + what + " is made with rows (from a query): only empty tables are made, the rows come apart.");
  return written;
}
/** Typed arrays a tagged value may name ($t) */
const __TYPED = new Set(["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView"]);
function __hasRowid(o) { return !/\\bWITHOUT\\s+ROWID\\b/i.test(String(o.sql || "")); }
/** Tables with the ones they refer to (foreign keys) first. */
function __tableOrder(sql, tables) {
  const names = new Set(tables.map((t) => t.name));
  const deps = new Map();
  for (const t of tables) {
    let fk = [];
    try { fk = sql.exec("PRAGMA foreign_key_list(" + __q(t.name) + ")").toArray(); } catch (e) {}
    deps.set(t.name, fk.map((f) => String(f.table)).filter((n) => n !== t.name && names.has(n)));
  }
  const out = [], done = new Set(), busy = new Set();
  const visit = (t) => {
    if (done.has(t.name) || busy.has(t.name)) return;
    busy.add(t.name);
    for (const d of deps.get(t.name) || []) { const x = tables.find((y) => y.name === d); if (x) visit(x); }
    busy.delete(t.name);
    done.add(t.name);
    out.push(t);
  };
  tables.forEach(visit);
  return out;
}
function __kvCount(storage) {
  return (async () => {
    let n = 0, after;
    for (;;) {
      const page = await storage.list(after === undefined ? { limit: 1000 } : { startAfter: after, limit: 1000 });
      if (!page.size) break;
      n += page.size;
      for (const k of page.keys()) after = k;
      if (page.size < 1000) break;
    }
    return n;
  })();
}
function __tableCounts(sql) {
  const out = {};
  const sh = __shadows(sql);
  for (const o of __userObjects(sql)) {
    if (o.type !== "table" || sh.has(o.name)) continue;
    const cols = __columns(sql, o.name);
    out[o.name] = { rows: __count(sql, o.name), bytes: __dataBytes(sql, o.name, cols) };
  }
  return out;
}
async function __moveOp(ctx, op, request, info) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const sql = ctx.storage.sql;
  // Rows an import's phase wrote, by the database's own count: indexes too,
  // and, in an error's answer, those it wrote before it failed (the app's
  // usage, do-import.ts)
  let written = 0;
  try {
    if (op === "${MOVE_COUNTS_OP}") return json({ ok: true, tables: __tableCounts(sql), kv: await __kvCount(ctx.storage) });
    if (op === "${MOVE_EXPORT_OP}") {
      const maxBytes = Math.min(Math.max(Number(body.maxBytes) || 2000000, 10000), 8000000);
      let cur = body.cursor || null;
      const out = { ok: true };
      if (!cur) {
        const objs = __userObjects(sql);
        if (objs.some((o) => /^\\s*CREATE\\s+VIRTUAL\\s+TABLE/i.test(o.sql))) throw new Error("NO_MOVE: this database has a virtual table (full-text search), which a move can't copy yet.");
        const tables = __tableOrder(sql, objs.filter((o) => o.type === "table")).map((o) => {
          const cols = __columns(sql, o.name);
          return { name: o.name, sql: o.sql, cols, rowid: __hasRowid(o), rows: __count(sql, o.name), bytes: __dataBytes(sql, o.name, cols) };
        });
        let seq = [];
        try { if (__exists(sql, "sqlite_sequence")) seq = sql.exec("SELECT name, seq FROM sqlite_sequence").toArray(); } catch (e) {}
        out.schema = { tables, others: objs.filter((o) => o.type !== "table").map((o) => ({ type: o.type, name: o.name, sql: o.sql })), seq };
        out.cursor = { t: 0, after: null, kv: null, phase: tables.length ? "rows" : "kv", tables: tables.map((t) => ({ name: t.name, cols: t.cols, rowid: t.rowid })) };
        return json(out);
      }
      let bytes = 0;
      out.rows = [];
      out.kv = [];
      while (cur.phase !== "done" && bytes < maxBytes) {
        if (cur.phase === "rows") {
          const t = cur.tables[cur.t];
          if (!t) { cur.phase = "kv"; continue; }
          const cols = t.cols.map(__q).join(", ");
          let list;
          if (t.rowid) {
            list = sql.exec("SELECT rowid AS _openpolsia_rid" + (cols ? ", " + cols : "") + " FROM " + __q(t.name) + (cur.after === null ? "" : " WHERE rowid > ?") + " ORDER BY rowid LIMIT " + __MOVE_ROWS, ...(cur.after === null ? [] : [cur.after])).toArray();
          } else {
            list = sql.exec("SELECT " + (cols || "*") + " FROM " + __q(t.name) + " LIMIT " + __MOVE_ROWS + " OFFSET " + Number(cur.after || 0)).toArray();
          }
          const page = { table: t.name, cols: t.cols, rowid: t.rowid, rows: [] };
          for (const r of list) {
            const row = t.rowid ? [r._openpolsia_rid] : [];
            for (const c of t.cols) row.push(__cellOut(r[c]));
            page.rows.push(row);
            bytes += JSON.stringify(row).length;
            if (t.rowid) cur.after = r._openpolsia_rid;
            else cur.after = Number(cur.after || 0) + 1;
            if (bytes >= maxBytes) break;
          }
          if (page.rows.length) out.rows.push(page);
          if (list.length < __MOVE_ROWS && page.rows.length === list.length) { cur.t++; cur.after = null; }
          continue;
        }
        if (cur.phase === "kv") {
          const page = await ctx.storage.list(cur.kv === null ? { limit: 128 } : { startAfter: cur.kv, limit: 128 });
          for (const [k, v] of page) {
            const e = [k, __encVal(v, k, new Set())];
            out.kv.push(e);
            bytes += JSON.stringify(e).length;
            cur.kv = k;
          }
          if (page.size < 128) cur.phase = "done";
          continue;
        }
        cur.phase = "done";
      }
      out.cursor = cur.phase === "done" ? null : cur;
      return json(out);
    }
    if (op === "${MOVE_IMPORT_OP}") {
      if (body.phase === "begin") {
        // guard (do-import.ts): data here is replaced only when it came from
        // an earlier import that the app hasn't written to since, or with
        // replace; never by an empty export unless replace. fresh: the
        // platform never served this object before this import (it has no
        // record there), this instance has served nothing but the move and
        // no import was ever here: what it holds, its constructor made on
        // start for this import's own first request, and it goes unasked
        const fresh = body.fresh === true && !(info && info.served) && !__exists(sql, "${IMPORT_MARK_TABLE}") && !__exists(sql, "${SERVED_MARK_TABLE}");
        let had = false;
        if (body.guard) {
          const sh = __shadows(sql);
          const rows = (o) => { try { return sql.exec("SELECT 1 FROM " + __q(o.name) + " LIMIT 1").toArray().length > 0; } catch (e) { return true; } };
          had = !fresh && ((await ctx.storage.list({ limit: 1 })).size > 0 || __userObjects(sql).some((o) => o.type === "table" && !sh.has(o.name) && rows(o)));
          if (had && !body.replace) {
            const mark = __exists(sql, "${IMPORT_MARK_TABLE}") ? sql.exec("SELECT dirty FROM ${IMPORT_MARK_TABLE} WHERE id = 1").toArray()[0] : null;
            if (body.emptySource) return json({ ok: false, kept: true, error: "the old worker has no data for this object, and the object here has data: check the name. replace: true empties it." });
            if (!mark) return json({ ok: false, kept: true, error: "the object here has data that wasn't imported: replace: true replaces it with the old worker's." });
            if (Number(mark.dirty)) return json({ ok: false, kept: true, error: "the app wrote to the object here since its last import: replace: true replaces that with the old worker's." });
          }
          sql.exec("CREATE TABLE IF NOT EXISTS ${IMPORT_MARK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), run TEXT, at INTEGER, dirty INTEGER NOT NULL DEFAULT 0)");
          sql.exec("INSERT INTO ${IMPORT_MARK_TABLE} (id, run, at, dirty) VALUES (1, ?, ?, 0) ON CONFLICT (id) DO UPDATE SET run = excluded.run, at = excluded.at, dirty = 0", String(body.run || ""), Date.now());
        }
        // A new object: what its class's constructor made on start goes
        ctx.storage.transactionSync(() => {
          try { sql.exec("PRAGMA defer_foreign_keys = ON"); } catch (e) {}
          const now = __userObjects(sql);
          // A full-text table first: its shadow tables go with it (never by themselves)
          const sh = __shadows(sql);
          for (const o of now) if (o.type === "trigger") sql.exec("DROP TRIGGER IF EXISTS " + __q(o.name));
          for (const o of now) if (o.type === "view") sql.exec("DROP VIEW IF EXISTS " + __q(o.name));
          for (const o of now) if (o.type === "table" && __VTABLE.test(String(o.sql))) sql.exec("DROP TABLE IF EXISTS " + __q(o.name));
          for (const o of now) if (o.type === "table" && !sh.has(o.name) && !__VTABLE.test(String(o.sql))) sql.exec("DROP TABLE IF EXISTS " + __q(o.name));
          try { if (__exists(sql, "sqlite_sequence")) sql.exec("DELETE FROM sqlite_sequence"); } catch (e) {}
        });
        for (;;) {
          const page = await ctx.storage.list({ limit: 128 });
          if (!page.size) break;
          await ctx.storage.delete([...page.keys()]);
        }
        return json({ ok: true, had });
      }
      if (body.phase === "tables") {
        // Each statement makes exactly its own table and writes nothing (a
        // statement that does more is refused, the whole phase rolled back)
        ctx.storage.transactionSync(() => { for (const t of body.tables || []) written += __createOne(sql, t.sql, "table", t.name); });
        return json({ ok: true, written });
      }
      if (body.phase === "rows") {
        let n = 0;
        ctx.storage.transactionSync(() => {
          try { sql.exec("PRAGMA defer_foreign_keys = ON"); } catch (e) {}
          for (const page of body.rows || []) {
            const cols = (page.rowid ? ["rowid"] : []).concat(page.cols.map(String));
            const q = "INSERT INTO " + __q(page.table) + " (" + cols.map((c) => (c === "rowid" ? c : __q(c))).join(", ") + ") VALUES (" + cols.map(() => "?").join(", ") + ")";
            for (const row of page.rows) { written += Number(sql.exec(q, ...row.map(__cellIn)).rowsWritten) || 0; n++; }
          }
        });
        return json({ ok: true, rows: n, written });
      }
      if (body.phase === "kv") {
        const entries = body.kv || [];
        for (let i = 0; i < entries.length; i += 128) {
          const o = {};
          for (const [k, v] of entries.slice(i, i + 128)) o[k] = __decVal(v);
          await ctx.storage.put(o);
          written += Object.keys(o).length;
        }
        return json({ ok: true, keys: entries.length, written });
      }
      if (body.phase === "finish") {
        ctx.storage.transactionSync(() => {
          for (const o of body.others || []) written += __createOne(sql, o.sql, String(o.type), o.name);
          if (Array.isArray(body.seq) && body.seq.length && __exists(sql, "sqlite_sequence")) {
            for (const s of body.seq) {
              written += Number(sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", s.name).rowsWritten) || 0;
              written += Number(sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", s.name, s.seq).rowsWritten) || 0;
            }
          }
        });
        return json({ ok: true, tables: __tableCounts(sql), kv: await __kvCount(ctx.storage), written });
      }
      throw new Error("Unknown import phase.");
    }
    throw new Error("Unknown operation.");
  } catch (e) {
    let text = "Error";
    try { text = String((e && e.message) || e); } catch (x) {}
    return json({ ok: false, error: text.slice(0, 1000), ...(written ? { written } : {}) });
  }
}
`;
var MOVE_OPS_SOURCE = `${SCRIPT_OPS_JS}
${MOVE_OPS_JS}`;
var OBJECT_HEADER = "x-openpolsia-object";
var OBJECT_TARGET_HEADER = "x-openpolsia-object-target";
var OBJECT_MODE_HEADER = "x-openpolsia-mode";
var RESERVED_METHODS = ["fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError", "constructor", "then"];
var OBJECTS_JS = `const __CLASSES = __CLASS_LIST__;
const __ALIASES = __ALIAS_LIST__;
const __KV_LIST = __KV_NAMES__;
const __D1_LIST = __D1_NAMES__;
const __R2_MAP = __R2_BUCKETS__;
const __Q_PRODUCERS = __QUEUE_PRODUCERS__;
const __RESERVED = ${JSON.stringify(RESERVED_METHODS)};
const __envs = new WeakMap();
/** What the objects' SQL, key-value writes and WebSocket handlers used
 *  since the last answer (usage.ts): rows read and written (the cursors'
 *  rowsRead and rowsWritten, read when the answer goes out), WebSocket
 *  messages and their handlers' time. Sent with each answer (a header, a
 *  call's or an alarm's result), and from WebSocket handlers every 100
 *  messages or 10 seconds through env.__OBJECTS. */
const __usage = { cursors: [], read: 0, written: 0, msgs: 0, ms: 0, sentAt: Date.now() };
function __trackCursor(cur) {
  if (cur && typeof cur === "object") {
    __usage.cursors.push(cur);
    if (__usage.cursors.length > 500) __settleCursors();
  }
  return cur;
}
/** Rows a cursor had written when it was made (counted then, at once) */
const __wBase = new WeakMap();
function __settleCursors() {
  for (const c of __usage.cursors) {
    try {
      __usage.read += Number(c.rowsRead) || 0;
      __usage.written += Math.max(0, (Number(c.rowsWritten) || 0) - (__wBase.get(c) || 0));
    } catch (e) {}
  }
  __usage.cursors.length = 0;
}
/** Before a write: at most ${ROWS_PER_SECOND} rows a second per object. */
function __writeRate(owner) {
  if (!owner) return;
  const now = Date.now();
  if (now - (owner.wAt || 0) >= 1000) { owner.wAt = now; owner.wn = 0; }
  if ((owner.wn || 0) >= ${ROWS_PER_SECOND}) throw new Error("This object writes too fast: at most ${ROWS_PER_SECOND} rows a second. Slow down (write fewer rows, or spread them out).");
}
/** After a write: counted at once; past ${ROWS_REPORT_AT} rows since the last
 *  report, reported now (from requests, calls, alarms and sockets alike). */
function __wrote(owner, n) {
  if (!owner || !(n > 0)) return;
  __usage.written += n;
  owner.wn = (owner.wn || 0) + n;
  if (__usage.written >= ${ROWS_REPORT_AT}) __reportWs(owner, true);
}
/** An imported object (do-import.ts) written by its app: marked once
 *  (${IMPORT_MARK_TABLE}.dirty), so a later import doesn't replace those
 *  writes unless asked to. One lookup per instance, one write per import. */
function __markWritten(owner) {
  if (!owner || owner.ctor || owner.importMark === false) return;
  try {
    const sql = owner.ctx && owner.ctx.storage && owner.ctx.storage.sql;
    if (!sql) { owner.importMark = false; return; }
    if (owner.importMark === undefined) {
      const clean = __hasObject(sql, "${IMPORT_MARK_TABLE}") && __rawExec(sql, "SELECT dirty FROM ${IMPORT_MARK_TABLE} WHERE id = 1").toArray().some((r) => !Number(r.dirty));
      if (!clean) { owner.importMark = false; return; }
    }
    __rawExec(sql, "UPDATE ${IMPORT_MARK_TABLE} SET dirty = 1 WHERE id = 1");
    owner.importMark = false;
  } catch (e) {}
}
function __kvRows(a) {
  try {
    const k = a[0];
    return Array.isArray(k) ? k.length : k && typeof k === "object" ? Object.keys(k).length : 1;
  } catch (e) { return 1; }
}
/** WebSockets accepted without hibernation (ws.accept()) keep the object
 *  in memory, billed as duration, while open: that time counts as busy
 *  (with at least one open), their messages count, and every 10 seconds
 *  it is reported. The Hibernation API (ctx.acceptWebSocket) is the cheap
 *  way; the prompt says so. */
const __ws = { open: 0, mark: 0, sockets: new Set(), self: null, timer: null };
function __wsTick() {
  if (__ws.open > 0) { const now = Date.now(); __usage.ms += now - __ws.mark; __ws.mark = now; }
}
function __wsClosed(s) {
  if (!__ws.sockets.delete(s)) return;
  __wsTick();
  __ws.open--;
  if (!__ws.open && __ws.timer) { clearInterval(__ws.timer); __ws.timer = null; }
}
(function __watchAccept() {
  try {
    const proto = typeof WebSocket !== "undefined" && WebSocket.prototype;
    if (!proto || typeof proto.accept !== "function" || proto.accept.__openpolsia) return;
    const orig = proto.accept;
    const f = function () {
      const out = orig.apply(this, arguments);
      // Only in a Durable Object (a stateless worker has no duration)
      if (__ws.self) {
        const s = this;
        __wsTick();
        if (__ws.open++ === 0) __ws.mark = Date.now();
        __ws.sockets.add(s);
        try {
          s.addEventListener("message", () => { __usage.msgs++; });
          s.addEventListener("close", () => __wsClosed(s));
          s.addEventListener("error", () => __wsClosed(s));
        } catch (e) {}
        if (!__ws.timer) __ws.timer = setInterval(() => __reportWs(__ws.self, true), 10000);
      }
      return out;
    };
    f.__openpolsia = true;
    proto.accept = f;
  } catch (e) {}
})();
/** env.FILES with its calls counted (FILE_OPS_PER_REQUEST): per request
 *  (c fresh per request), or per second in an object (c.window). */
function __cappedFiles(files, c) {
  if (!files || typeof files !== "object" || typeof files.get !== "function") return files;
  const wrap = (name) => (...a) => {
    if (c.window) {
      const now = Date.now();
      if (now - c.at >= 1000) { c.at = now; c.n = 0; }
    }
    if (++c.n > ${FILE_OPS_PER_REQUEST}) {
      return Promise.reject(new Error("At most ${FILE_OPS_PER_REQUEST} file operations (env.FILES) per " + (c.window ? "second in a Durable Object" : "request") + ": batch them (list, then fewer gets), or spread them out."));
    }
    return files[name](...a);
  };
  return { get: wrap("get"), head: wrap("head"), put: wrap("put"), list: wrap("list"), delete: wrap("delete") };
}
/** The env a stateless app's request sees: env.OBJECTS, env.FILES counted
 *  for this request. */
function __envFor(env) {
  const base = __envOf(env);
  if (!base || typeof base !== "object" || !base.FILES || typeof base.FILES.get !== "function") return base;
  return __withBuckets(Object.assign({}, base, { FILES: __cappedFiles(base.FILES, { n: 0 }) }));
}
/** The env an object sees: env.FILES counted per second. */
function __envForObject(env) {
  const base = __envOf(env);
  if (!base || typeof base !== "object" || !base.FILES || typeof base.FILES.get !== "function") return base;
  return __withBuckets(Object.assign({}, base, { FILES: __cappedFiles(base.FILES, { n: 0, at: 0, window: true }) }));
}
/** The wrangler config's R2 buckets, on the (counted) env.FILES */
function __withBuckets(e) {
  const files = e.FILES;
  for (const name of Object.keys(__R2_MAP)) e[name] = __r2Of(files, __R2_MAP[name]);
  return e;
}
function __takeUsage() {
  __wsTick();
  __settleCursors();
  const u = [__usage.read, __usage.written, __usage.msgs, Math.round(__usage.ms)];
  __usage.read = 0; __usage.written = 0; __usage.msgs = 0; __usage.ms = 0;
  __usage.sentAt = Date.now();
  return u.some((n) => n > 0) ? u : null;
}
function __withUsage(res) {
  try { const u = __takeUsage(); if (u) res.headers.set("${USAGE_HEADER}", u.join(",")); } catch (e) {}
  return res;
}
/** From WebSocket handlers (no answer to carry it): sent now and then; the
 *  answer says whether the company's monthly budget is reached. */
function __reportWs(self, now) {
  const b = self && self.env && self.env.__OBJECTS;
  if (!b || typeof b.reportUsage !== "function") return;
  if (!now && __usage.msgs < 100 && Date.now() - __usage.sentAt < 10000) return;
  const u = __takeUsage();
  if (!u) return;
  try {
    Promise.resolve(b.reportUsage(self.cls, u)).then((r) => {
      if (!r || typeof r !== "object") return;
      self.budget = r.budget || null;
      // The budget is reached: sockets without hibernation close too
      if (self.budget) for (const s of [...__ws.sockets]) { try { s.close(1013, "This app's monthly budget is reached"); } catch (e) {} __wsClosed(s); }
    }, () => {});
  } catch (e) {}
}
function __objectsOf(binding) {
  const ns = {};
  for (const cls of __CLASSES) {
    const stubOf = (name) => {
      name = String(name);
      const target = {
        name,
        // Through the binding's fetch (not RPC), so WebSocket upgrades pass
        fetch(input, init) {
          const req = new Request(input, init);
          const h = new Headers(req.headers);
          h.set("${OBJECT_TARGET_HEADER}", cls + "/" + name);
          return binding.fetch(new Request(req, { headers: h }));
        }
      };
      return new Proxy(target, {
        get(t, p) {
          if (p in t) return t[p];
          if (typeof p !== "string" || __RESERVED.includes(p)) return undefined;
          return (...args) => binding.call(cls, name, p, args);
        }
      });
    };
    const space = { idFromName: __objectName, idFromString: (s) => String(s), newUniqueId: __uniqueName, get: (id) => stubOf(__objectName(id)), getByName: (n) => stubOf(__objectName(n)) };
    space.jurisdiction = (j) => { __noJurisdiction(j); return space; };
    ns[cls] = Object.freeze(space);
  }
  return Object.freeze(ns);
}
/** An object's name as OpenPolsia keeps it: a name of 1-64 letters, digits,
 *  ".", "_" and "-" as it is; any other text (an email address, a path) as
 *  "n-" and a hash of it (about 106 bits: the same text, the same name). */
function __objectName(n) {
  const s = String(n);
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s)) return s;
  const h = (seed) => {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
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
/** No region guarantee here (research/eu-storage.md): asking for one fails
 *  (up to r29 it was ignored). Asking for none is fine, as on Cloudflare. */
function __noJurisdiction(j) {
  if (j === undefined || j === null || j === "") return;
  throw new Error("jurisdiction " + JSON.stringify(String(j).slice(0, 40)) + ": OpenPolsia can't keep Durable Objects in one region yet. Nothing was stored. Remove it only if storage without that guarantee is fine.");
}
/** newUniqueId(): a new random name (64 hex characters, like Cloudflare's ids). */
function __uniqueName(o) {
  __noJurisdiction(o && o.jurisdiction);
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function __envOf(env) {
  if (!env || typeof env !== "object" || !(env.__OBJECTS || env.${CACHE_BINDING})) return env;
  let out = __envs.get(env);
  if (!out) {
    out = Object.assign({}, env);
    delete out.${CACHE_BINDING};
    if (!env.__OBJECTS) { __envs.set(env, out); return out; }
    delete out.__OBJECTS;
    out.OBJECTS = __objectsOf(env.__OBJECTS);
    // The wrangler config's Durable Object bindings: env.COUNTER is env.OBJECTS.Counter
    for (const name of Object.keys(__ALIASES)) if (out.OBJECTS[__ALIASES[name]]) out[name] = out.OBJECTS[__ALIASES[name]];
    // KV namespaces: env.CACHE is the namespace's object, by the KV API
    for (const name of __KV_LIST) out[name] = __kvOf(env.__OBJECTS, name);
    // D1 databases: env.DB is the database's object, by the D1 API
    for (const name of __D1_LIST) out[name] = __d1Of(env.__OBJECTS, name);
    // Queue producers: env.JOBS sends to the queue's object
    for (const name of Object.keys(__Q_PRODUCERS)) out[name] = __queueOf(env.__OBJECTS, __Q_PRODUCERS[name].queue, __Q_PRODUCERS[name].delay || 0);
    __envs.set(env, out);
  }
  return out;
}
/** The statements of one exec, split at ";" outside quotes and comments. */
function __statements(q) {
  const s = String(q || "");
  const out = [];
  let cur = "", quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (quote === "--" ? ch === "\\n" : quote === "/*" ? ch === "/" && s[i - 1] === "*" : ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "\`") { quote = ch; cur += ch; continue; }
    if (ch === "[") { quote = "]"; cur += ch; continue; }
    if (ch === "-" && s[i + 1] === "-") { quote = "--"; cur += ch; continue; }
    if (ch === "/" && s[i + 1] === "*") { quote = "/*"; cur += ch; continue; }
    if (ch === ";") { if (cur.trim()) out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
/** What one SQL statement does to the database's size: "grow", "shrink" or
 *  nothing (a read). A look at its first word, as far as possible. */
function __writeKind(q, exists) {
  const s = String(q || "").replace(/^(\\s|--[^\\n]*(\\n|$)|\\/\\*[\\s\\S]*?\\*\\/)+/, "");
  const m = s.match(/^([A-Za-z]+)/);
  const w = m ? m[1].toUpperCase() : "";
  if (w === "CREATE") {
    // CREATE ... IF NOT EXISTS of something that exists changes nothing
    const c = s.match(/^CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?(?:UNIQUE\\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\\s+IF\\s+NOT\\s+EXISTS\\s+(?:"([^"]+)"|\\[([^\\]]+)\\]|\`([^\`]+)\`|([A-Za-z0-9_$]+))/i);
    if (c && exists && exists(c[1] || c[2] || c[3] || c[4])) return null;
    return "grow";
  }
  if (w === "INSERT" || w === "REPLACE" || w === "UPDATE" || w === "ALTER") return "grow";
  if (w === "DELETE" || w === "DROP") return "shrink";
  if (w === "WITH") return /\\b(INSERT|REPLACE|UPDATE)\\b/i.test(s) ? "grow" : /\\bDELETE\\b/i.test(s) ? "shrink" : null;
  // A PRAGMA that sets something (PRAGMA x = y) writes
  if (w === "PRAGMA") return /^PRAGMA\\s+[\\w.]+\\s*=/i.test(s) ? "grow" : null;
  return null;
}
/** The strongest of several statements: "grow" over "shrink" over a read. */
function __writeKinds(q, exists) {
  let kind = null;
  for (const st of __statements(q)) {
    const k = __writeKind(st, exists);
    if (k === "grow") return "grow";
    if (k === "shrink") kind = "shrink";
  }
  return kind;
}
/** Writes the object may not make now: none in read-only mode, nothing that grows the database over its soft limit or
 *  while the company is full (deleting always works). For every way in:
 *  requests, GET handlers, RPC methods, alarms, WebSocket handlers, every
 *  statement of an exec, a transaction's put. OpenPolsia's own operations
 *  (scripts) use the unguarded originals (__rawCtx), never this.
 *  It runs inside the app's own sandbox: a cost guard, not a security wall. */
function __guard(self, kind) {
  if (!kind || !self) return;
  if (self.budget) throw new Error("This app's monthly budget is reached: it can't save data until next month.");
  if (self.mode === "moving") throw new Error("This app is moving to another company: its data is read-only for a few seconds. Try again in a moment.");
  if (self.mode === "ro") throw new Error("This object is read-only now: on the free plan, Durable Objects besides the app's main one can only be read.");
  if (kind === "grow" && (self.mode === "full" || __sizeOf(self.ctx) > LIMIT)) throw new Error("This app's database is full: only deleting data works now.");
}
/** Which object a storage or its SQL belongs to (the guard's state). */
const __owners = new WeakMap();
/** The runtime's own methods, kept here only (app code reaches the guarded
 *  ones, also through the prototypes once they are replaced). */
const __orig = { exec: null, put: null, delete: null, transaction: null, kvPut: null, kvDelete: null };
/** ... or, when replaced on the object itself (tests), per object */
const __origOf = new WeakMap();
function __put(obj, k, f) {
  try { obj[k] = f; } catch (e) {}
  if (obj[k] !== f) { try { Object.defineProperty(obj, k, { value: f, configurable: true, writable: true }); } catch (e) {} }
  return obj[k] === f;
}
/** Replace a method on the runtime's prototype (so the original isn't
 *  reachable from app code), or on the object itself when its prototype is
 *  a plain object (tests). key: its name in __orig (default: name). */
function __replace(obj, name, make, key) {
  const proto = Object.getPrototypeOf(obj);
  if (proto && proto !== Object.prototype && Object.prototype.hasOwnProperty.call(proto, name) && typeof proto[name] === "function") {
    if (!proto[name].__openpolsia) {
      const orig = proto[name];
      __orig[key || name] = orig;
      const f = make(orig);
      f.__openpolsia = true;
      if (__put(proto, name, f)) return;
    } else return;
  }
  const own = obj[name];
  if (typeof own !== "function" || own.__openpolsia) return;
  __origOf.set(obj, Object.assign(__origOf.get(obj) || {}, { [name]: own }));
  const f = make(own);
  f.__openpolsia = true;
  __put(obj, name, f);
}
function __rawExec(sql, q, ...b) {
  const own = __origOf.get(sql);
  return ((own && own.exec) || __orig.exec || sql.exec).call(sql, q, ...b);
}
function __rawChanges(sql) {
  try { return Number(__rawExec(sql, "SELECT total_changes() AS n").toArray()[0].n); } catch (e) { return null; }
}
/** A statement that changes rows (INSERT, REPLACE, UPDATE, DELETE), not schema */
function __rowWrites(q) {
  for (const st of __statements(q)) {
    const s = String(st || "").replace(/^(\\s|--[^\\n]*(\\n|$)|\\/\\*[\\s\\S]*?\\*\\/)+/, "");
    if (/^(INSERT|REPLACE|UPDATE|DELETE)\\b/i.test(s) || (/^WITH\\b/i.test(s) && /\\b(INSERT|REPLACE|UPDATE|DELETE)\\b/i.test(s))) return true;
  }
  return false;
}
function __hasObject(sql, name) {
  try { return __rawExec(sql, "SELECT 1 FROM sqlite_master WHERE name = ?", name).toArray().length > 0; } catch (e) { return false; }
}
/** A transaction's txn with put and delete guarded. */
function __guardTxn(self, txn) {
  return new Proxy(txn, {
    get(t, p) {
      if (p === "put") return (...a) => { __guard(self, "grow"); __markWritten(self); return t.put(...a); };
      if (p === "delete") return (...a) => { __guard(self, "shrink"); __markWritten(self); return t.delete(...a); };
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
}
function __patchStorage(ctx, env, self) {
  // The runtime's DurableObject wants the real ctx (a Proxy fails its
  // check), so the storage's methods are replaced in place
  const binding = env && env.__OBJECTS;
  const alarm = (op, time) => {
    if (!binding) return Promise.reject(new Error("Alarms aren't available here."));
    const t = time === undefined || time === null ? null : Number(time instanceof Date ? time.getTime() : time);
    if (!self.name) {
      if (op === "get") return Promise.resolve(self.pending && self.pending.op === "set" ? self.pending.time : null);
      self.pending = { op, time: t };
      return Promise.resolve();
    }
    return binding.setAlarmOf(self.cls, self.name, op, t);
  };
  const s = ctx && ctx.storage;
  if (!s) return;
  self.ctx = ctx;
  __put(s, "setAlarm", (time) => alarm("set", time));
  __put(s, "getAlarm", () => alarm("get"));
  __put(s, "deleteAlarm", () => alarm("delete"));
  // The write guard (__guard), on SQL and the key-value API
  __owners.set(s, self);
  const sql = s.sql;
  if (sql && typeof sql.exec === "function") {
    __owners.set(sql, self);
    __replace(sql, "exec", (orig) => function (q, ...b) {
      const owner = __owners.get(this) || (this === sql ? self : null);
      const kind = owner ? __writeKinds(q, (name) => __hasObject(this, name)) : null;
      if (owner) {
        __guard(owner, kind);
        if (kind) __writeRate(owner);
      }
      // An imported object not yet written to: only a statement that changes
      // rows marks it (total_changes; never a CREATE or DROP, whose schema
      // rows workerd counts in rowsWritten, nor the constructor)
      const track = !!(owner && kind && !owner.ctor && owner.importMark !== false);
      const tc0 = track ? __rawChanges(this) : null;
      const cur = orig.call(this, q, ...b);
      if (!owner) return cur;
      __trackCursor(cur);
      let w = 0;
      try { w = Number(cur && cur.rowsWritten) || 0; } catch (e) {}
      if (w > 0) { __wBase.set(cur, w); __wrote(owner, w); }
      if (track) {
        const tc1 = __rawChanges(this);
        if ((tc0 !== null && tc1 !== null && tc1 !== tc0) || (w > 0 && __rowWrites(q))) __markWritten(owner);
      }
      return cur;
    });
  }
  __replace(s, "put", (orig) => function (...a) {
    const owner = __owners.get(this);
    try { __guard(owner, "grow"); __writeRate(owner); } catch (e) { return Promise.reject(e); }
    __wrote(owner, __kvRows(a));
    __markWritten(owner);
    return orig.apply(this, a);
  });
  __replace(s, "delete", (orig) => function (...a) {
    const owner = __owners.get(this);
    try { __guard(owner, "shrink"); __writeRate(owner); } catch (e) { return Promise.reject(e); }
    __wrote(owner, __kvRows(a));
    __markWritten(owner);
    return orig.apply(this, a);
  });
  __replace(s, "transaction", (orig) => function (fn, ...rest) {
    const owner = __owners.get(this);
    return orig.call(this, owner ? (txn) => fn(__guardTxn(owner, txn)) : fn, ...rest);
  });
  // The synchronous key-value API (ctx.storage.kv): the same, throwing
  const kv = __syncKvOf(s);
  if (kv) {
    __owners.set(kv, self);
    __replace(kv, "put", (orig) => function (...a) {
      const owner = __owners.get(this);
      __guard(owner, "grow");
      __writeRate(owner);
      __wrote(owner, 1);
      __markWritten(owner);
      return orig.apply(this, a);
    }, "kvPut");
    __replace(kv, "delete", (orig) => function (...a) {
      const owner = __owners.get(this);
      __guard(owner, "shrink");
      __writeRate(owner);
      __wrote(owner, 1);
      __markWritten(owner);
      return orig.apply(this, a);
    }, "kvDelete");
  }
}
/** ctx.storage.kv, or null (a storage without it) */
function __syncKvOf(s) {
  let kv = null;
  try { kv = s.kv; } catch (e) {}
  return kv && typeof kv.put === "function" && typeof kv.delete === "function" ? kv : null;
}
/** The ctx OpenPolsia's own operations (app scripts, restores) use:
 *  the same storage, with the runtime's unguarded methods. A script's own
 *  calls go through it; ordinary requests running meanwhile stay guarded. */
function __rawCtx(ctx) {
  const s = ctx.storage;
  const raw = (name) => {
    const own = __origOf.get(s);
    return ((own && own[name]) || __orig[name] || s[name]).bind(s);
  };
  const sql = new Proxy(s.sql, {
    get(t, p) {
      if (p === "exec") return (q, ...b) => __rawExec(t, q, ...b);
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
  const kv = __syncKvOf(s);
  const rawKv = kv && new Proxy(kv, {
    get(t, p) {
      if (p === "put" || p === "delete") {
        const own = __origOf.get(t);
        return ((own && own[p]) || __orig[p === "put" ? "kvPut" : "kvDelete"] || t[p]).bind(t);
      }
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
  const storage = new Proxy(s, {
    get(t, p) {
      if (p === "sql") return sql;
      if (p === "kv" && rawKv) return rawKv;
      if (p === "put" || p === "delete" || p === "transaction") return raw(p);
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    }
  });
  return { storage };
}
function __sizeOf(ctx) {
  try { return ctx.storage.sql.databaseSize; } catch (e) { return -1; }
}
/** ctx.blockConcurrencyWhile, for a constructor's setup: a callback the
 *  constructor starts keeps self.ctor on until it ends (its writes after
 *  an await are the constructor's too). Started later: as it is. */
function __ctorBlocks(ctx, self) {
  let own;
  try { own = ctx.blockConcurrencyWhile; } catch (e) { return; }
  if (typeof own !== "function") return;
  const f = function (fn, ...rest) {
    if (!self.ctor || typeof fn !== "function") return own.call(this, fn, ...rest);
    self.ctorWait++;
    const end = () => { if (--self.ctorWait <= 0 && self.built) self.ctor = false; };
    return own.call(this, async () => { try { return await fn(); } finally { end(); } }, ...rest);
  };
  try { Object.defineProperty(ctx, "blockConcurrencyWhile", { value: f, configurable: true, writable: true }); } catch (e) {}
}
/** The first event of the app on this instance: served, also in the
 *  object itself (SERVED_MARK_TABLE, written once, unguarded) */
function __servedMark(self) {
  if (!self || self.served) return;
  self.served = true;
  try {
    const sql = self.ctx.storage.sql;
    if (__hasObject(sql, "${SERVED_MARK_TABLE}")) return;
    __rawExec(sql, "CREATE TABLE IF NOT EXISTS ${SERVED_MARK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER)");
    __rawExec(sql, "INSERT OR IGNORE INTO ${SERVED_MARK_TABLE} (id, at) VALUES (1, ?)", Date.now());
  } catch (e) {}
}
/** Cloudflare's error once an instance made its 1,000 subrequests (they
 *  add up over its whole life: AppHost restarts it) */
function __outOfCalls(text) { return /Too many subrequests by single Worker invocation/i.test(String(text || "")); }
/** The answer tells the AppHost this instance is out of subrequests
 *  (spent: a queue's alarm is set there) and whether it may restart once
 *  idle: not while it holds WebSockets, hibernating or ws.accept()ed (a
 *  restart closes them; keep) */
function __spentMark(self, out) {
  if (!self || !self.spent || !out || typeof out !== "object") return;
  out.spent = true;
  let open = __ws.open > 0;
  try { if (!open && typeof self.ctx.getWebSockets === "function" && self.ctx.getWebSockets().length) open = true; } catch (e) {}
  if (open) out.keep = true;
}
/** A class written before \`extends DurableObject\` (constructor(state)):
 *  the root of its chain gets DurableObject as its base, so the AppHost's
 *  RPC calls reach it (__openpolsiaAlarm for its alarm(), workerd refuses
 *  RPC to a class without it). Its own constructor runs as it is. */
function __asDurableObject(Base) {
  try {
    if (Base.prototype instanceof __DO) return;
    let p = Base.prototype;
    while (Object.getPrototypeOf(p) && Object.getPrototypeOf(p) !== Object.prototype) p = Object.getPrototypeOf(p);
    let c = Base;
    while (Object.getPrototypeOf(c) && Object.getPrototypeOf(c) !== Function.prototype) c = Object.getPrototypeOf(c);
    // (never a built-in's, e.g. EventTarget: every one of those would change)
    if (p !== c.prototype || /\\[native code\\]/.test(Function.prototype.toString.call(c))) return;
    Object.setPrototypeOf(p, __DO.prototype);
    Object.setPrototypeOf(c, __DO);
  } catch (e) {}
}
function __wrapObject(Base, cls) {
  if (typeof Base !== "function") return Base;
  __asDurableObject(Base);
  return class extends Base {
    constructor(ctx, env) {
      // ctor: what the class's constructor writes isn't the app's write to
      // an imported object (it runs again after every import), also inside
      // a blockConcurrencyWhile it starts (after an await there): ctor
      // stays on until the last of those callbacks ends, before the first
      // request comes in. served: a request, call, alarm or socket other
      // than OpenPolsia's own move reached this instance.
      const self = { cls, name: null, pending: null, env, mode: "", ctx, ctor: true, ctorWait: 0, built: false, served: false };
      __patchStorage(ctx, env, self);
      __ctorBlocks(ctx, self);
      __ws.self = self;
      const objEnv = __envForObject(env);
      super(ctx, objEnv);
      // A class written before \`extends DurableObject\` (constructor(state))
      // never sets this.ctx, which the wrapper reads on every request
      if (this.ctx === undefined) this.ctx = ctx;
      // (and its env, which runAppScript's scripts get, if it named it otherwise)
      if (this.env === undefined) this.env = objEnv;
      self.built = true;
      if (!self.ctorWait) self.ctor = false;
      this.__openpolsia = self;
    }
    __openpolsiaIdentify(name) {
      const self = this.__openpolsia;
      if (!self || self.name || !name) return;
      self.name = String(name);
      const p = self.pending;
      self.pending = null;
      if (p && self.env && self.env.__OBJECTS) {
        try { self.env.__OBJECTS.setAlarmOf(self.cls, self.name, p.op, p.time).catch(function () {}); } catch (e) {}
      }
    }
    async fetch(request) {
      this.__openpolsiaIdentify(request.headers.get("${OBJECT_HEADER}"));
      const self = this.__openpolsia;
      if (self) self.mode = request.headers.get("${OBJECT_MODE_HEADER}") || "";
      if (request.headers.has("${OBJECT_HEADER}") || request.headers.has("${OBJECT_MODE_HEADER}")) {
        const h = new Headers(request.headers);
        h.delete("${OBJECT_HEADER}");
        h.delete("${OBJECT_MODE_HEADER}");
        request = new Request(request, { headers: h });
      }
      try { (globalThis[Symbol.for("openpolsia.ctx")] ||= new WeakMap()).set(request, this.ctx); } catch (e) {}
      let size = __sizeOf(this.ctx);
      const op = request.headers.get("${OP_HEADER}");
      const moving = op === "${MOVE_EXPORT_OP}" || op === "${MOVE_IMPORT_OP}" || op === "${MOVE_COUNTS_OP}";
      if (!moving) __servedMark(self);
      // A request that reached the object passed the budget (the edge and
      // the AppHost stop the others); OpenPolsia's own operations say nothing
      if (self && !op) self.budget = null;
      if (op === "query") {
        const res = await readOnlyQuery(this.ctx, request);
        res.headers.set("${DB_BYTES_HEADER}", String(size));
        return __withUsage(res);
      }
      // A move to another company (app-move.ts): its own reads and writes,
      // unguarded (the source is frozen read-only meanwhile)
      if (moving) {
        // An import (re)makes the mark of the app's writes: looked up again
        if (op === "${MOVE_IMPORT_OP}") { const own = __owners.get(this.ctx.storage); if (own) own.importMark = undefined; }
        const res = await __moveOp(__rawCtx(this.ctx), op, request, { served: !!(self && self.served) });
        res.headers.set("${DB_BYTES_HEADER}", String(__sizeOf(this.ctx)));
        return res;
      }
      // App scripts and restores (runAppScript, restoreAppDb): also when the
      // database is full, so data can be deleted; their own calls unguarded
      if (op === "${SCRIPT_OP}" || op === "${RESTORE_OP}") {
        const res = await __scriptOp(__rawCtx(this.ctx), this.env, op, request, this.ctx);
        res.headers.set("${DB_BYTES_HEADER}", String(__sizeOf(this.ctx)));
        return __attachLogs(res);
      }
      // A cron run (app-crons.ts): like a request that writes, it pauses
      // while the database is full
      if (op === "${SCHEDULED_OP}") {
        let res;
        if (size > LIMIT) res = json({ ok: false, error: "This app's database is full: its crons pause until data is deleted (runAppScript)." });
        else res = await __scheduled(request, typeof this.scheduled === "function" ? (event) => this.scheduled(event) : null);
        res.headers.set("${DB_BYTES_HEADER}", String(__sizeOf(this.ctx)));
        return __withUsage(res);
      }
      if (size > HARD || (size > LIMIT && request.method !== "GET" && request.method !== "HEAD")) {
        return new Response(JSON.stringify({ error: "This app's database is full." }), {
          status: 507, headers: { "content-type": "application/json", "${DB_BYTES_HEADER}": String(size) }
        });
      }
      let res;
      try { res = await super.fetch(request); } catch (e) { return __crash(e); }
      if (!res || !(res instanceof Response) || res.webSocket || res.status === 101) return res;
      let out;
      try { out = new Response(res.body, res); } catch (e) { return res; }
      out.headers.set("${DB_BYTES_HEADER}", String(__sizeOf(this.ctx)));
      return __withUsage(__attachLogs(out));
    }
    /** A method called through env.OBJECTS: its value, or its error as
     *  text, with the console lines so far and the database size. */
    async __openpolsiaCall(method, args, name, mode, host) {
      const out = await this.__openpolsiaCallOf(method, args, name, mode, host);
      if (out && typeof out === "object") out.usage = __takeUsage();
      __spentMark(this.__openpolsia, out);
      return out;
    }
    async __openpolsiaCallOf(method, args, name, mode, host) {
      this.__openpolsiaIdentify(name);
      if (this.__openpolsia) { this.__openpolsia.mode = mode || ""; this.__openpolsia.host = host && typeof host === "object" ? host : null; __servedMark(this.__openpolsia); }
      const size = __sizeOf(this.ctx);
      if (typeof method !== "string" || method.startsWith("_") || __RESERVED.includes(method) || typeof this[method] !== "function") {
        return { error: "This object has no method " + JSON.stringify(String(method)).slice(0, 80) + " to call.", logs: __takeLogs(), bytes: size };
      }
      if (size > HARD) return { error: "This app's database is full.", logs: __takeLogs(), bytes: size };
      try {
        const value = await this[method](...(Array.isArray(args) ? args : []));
        return { value, logs: __takeLogs(), bytes: __sizeOf(this.ctx) };
      } catch (e) {
        let text = "Error";
        try { text = __str(e); } catch (x) {}
        try { __push("exception", text.slice(0, 4000)); } catch (x) {}
        if (__outOfCalls(text) && this.__openpolsia) this.__openpolsia.spent = true;
        return { error: __wf(text).slice(0, 3000), logs: __takeLogs(), bytes: __sizeOf(this.ctx) };
      }
    }
    /** The AppHost's alarm, for this object's alarm(info). A full database
     *  pauses it (no retry); an error is returned (the AppHost throws, so
     *  Cloudflare retries). */
    async __openpolsiaAlarm(info, name, mode, host) {
      const out = await this.__openpolsiaAlarmOf(info, name, mode, host);
      if (out && typeof out === "object") out.usage = __takeUsage();
      __spentMark(this.__openpolsia, out);
      return out;
    }
    async __openpolsiaAlarmOf(info, name, mode, host) {
      this.__openpolsiaIdentify(name);
      if (this.__openpolsia) { this.__openpolsia.mode = mode || ""; this.__openpolsia.host = host && typeof host === "object" ? host : null; __servedMark(this.__openpolsia); }
      // (A queue's alarm runs anyway: delivering and expiring shrink it)
      if (__sizeOf(this.ctx) > LIMIT && cls !== "__Queue") return { ok: true, paused: "full", logs: __takeLogs() };
      if (typeof this.alarm !== "function") return { ok: true, none: true, logs: __takeLogs() };
      try {
        await this.alarm(info || { retryCount: 0, isRetry: false });
        return { ok: true, logs: __takeLogs(), bytes: __sizeOf(this.ctx) };
      } catch (e) {
        let text = "Error";
        try { text = __str(e); } catch (x) {}
        try { __push("exception", "alarm: " + text.slice(0, 4000)); } catch (x) {}
        if (__outOfCalls(text) && this.__openpolsia) this.__openpolsia.spent = true;
        return { ok: false, error: __wf(text).slice(0, 3000), logs: __takeLogs() };
      }
    }
    // WebSocket handlers (Hibernation API)
    async webSocketMessage(ws, message) {
      const self = this.__openpolsia;
      __servedMark(self);
      // The company's monthly budget is reached: the socket closes (the
      // visitor's page can try again later)
      if (self && self.budget) {
        try { ws.close(1013, "This app's monthly budget is reached"); } catch (e) {}
        return;
      }
      const t0 = Date.now();
      __usage.msgs++;
      try {
        if (typeof super.webSocketMessage === "function") return await super.webSocketMessage(ws, message);
      } finally {
        __usage.ms += Date.now() - t0;
        __reportWs(self);
      }
    }
    async webSocketClose(ws, code, reason, wasClean) {
      __servedMark(this.__openpolsia);
      if (typeof super.webSocketClose === "function") return super.webSocketClose(ws, code, reason, wasClean);
    }
    async webSocketError(ws, error) {
      __servedMark(this.__openpolsia);
      if (typeof super.webSocketError === "function") return super.webSocketError(ws, error);
    }
  };
}
`;
var KV_CLASS = "__KV";
var KV_LIMITS = { keyBytes: 512, valueBytes: 25 * 1024 * 1024, metadataBytes: 1024, minTtlSeconds: 60, listKeys: 1e3, bulkKeys: 100, chunk: 1e6 };
var KV_STORE_JS = `const __KVL = ${JSON.stringify(KV_LIMITS)};
const __te = new TextEncoder(), __td = new TextDecoder();
function __bytes(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return __te.encode(String(v));
}
/** A BLOB for SQL: an ArrayBuffer of exactly these bytes. */
function __blob(u) { return u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? u.buffer : u.slice().buffer; }
class __KVStore extends __DO {
  /** The tables, or null for a read before the first write (a read never
   *  writes: it works while the object is read-only or full). */
  __has() {
    const sql = this.ctx.storage.sql;
    if (this.__ready) return sql;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv'").toArray().length) return null;
    this.__ready = true;
    return sql;
  }
  __init() {
    const sql = this.ctx.storage.sql;
    if (this.__ready) return sql;
    sql.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value BLOB, metadata TEXT, expiration INTEGER, chunks INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE INDEX IF NOT EXISTS kv_expiration ON kv (expiration) WHERE expiration IS NOT NULL");
    sql.exec("CREATE TABLE IF NOT EXISTS kv_chunk (key TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, n))");
    this.__ready = true;
    return sql;
  }
  /** [value, metadata] per key (null: none or expired), the value as text or bytes. */
  read(keys, text) {
    const sql = this.__has();
    if (!sql) return (Array.isArray(keys) ? keys : []).slice(0, __KVL.bulkKeys).map(() => null);
    const now = Math.floor(Date.now() / 1000);
    return (Array.isArray(keys) ? keys : []).slice(0, __KVL.bulkKeys).map((key) => {
      const row = sql.exec("SELECT value, metadata, chunks FROM kv WHERE key = ? AND (expiration IS NULL OR expiration > ?)", String(key), now).toArray()[0];
      if (!row) return null;
      // An empty value (stored as "": an empty BLOB may come back as NULL)
      let value = row.value === null || row.value === undefined ? "" : row.value;
      if (Number(row.chunks) > 0) {
        const parts = sql.exec("SELECT data FROM kv_chunk WHERE key = ? ORDER BY n", String(key)).toArray().map((r) => __bytes(r.data));
        const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
        let at = 0;
        for (const p of parts) { all.set(p, at); at += p.byteLength; }
        value = all;
      }
      if (text) value = typeof value === "string" ? value : __td.decode(__bytes(value));
      else value = typeof value === "string" ? __te.encode(value) : __bytes(value).slice();
      let metadata = null;
      if (row.metadata !== null && row.metadata !== undefined) { try { metadata = JSON.parse(row.metadata); } catch (e) {} }
      return [value, metadata];
    });
  }
  /** The key, size and metadata against the limits: the metadata (text or null) */
  __check(key, size, metadata) {
    const keyBytes = __te.encode(key).byteLength;
    if (keyBytes > __KVL.keyBytes) throw new Error("KV PUT failed: 414 UTF-8 encoded length of " + keyBytes + " exceeds key length limit of " + __KVL.keyBytes + ".");
    if (size > __KVL.valueBytes) throw new Error("KV PUT failed: 413 Value length of " + size + " exceeds limit of " + __KVL.valueBytes + ".");
    if (metadata === null || metadata === undefined) return null;
    metadata = String(metadata);
    const n = __te.encode(metadata).byteLength;
    if (n > __KVL.metadataBytes) throw new Error("KV PUT failed: 413 Metadata length of " + n + " exceeds limit of " + __KVL.metadataBytes + ".");
    return metadata;
  }
  write(key, value, expiration, metadata) {
    key = String(key);
    const text = typeof value === "string";
    const bytes = text ? null : __bytes(value);
    const size = text ? __te.encode(value).byteLength : bytes.byteLength;
    metadata = this.__check(key, size, metadata);
    const sql = this.__init();
    this.__sweep(sql);
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM kv_chunk WHERE key = ?", key);
      let stored = text ? value : bytes.byteLength ? __blob(bytes) : "";
      let chunks = 0;
      if (size > __KVL.chunk) {
        const b = bytes || __te.encode(value);
        for (let at = 0; at < b.byteLength; at += __KVL.chunk) sql.exec("INSERT INTO kv_chunk (key, n, data) VALUES (?, ?, ?)", key, chunks++, __blob(b.subarray(at, at + __KVL.chunk)));
        stored = null;
      }
      sql.exec("INSERT INTO kv (key, value, metadata, expiration, chunks) VALUES (?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, metadata = excluded.metadata, expiration = excluded.expiration, chunks = excluded.chunks", key, stored, metadata, expiration ? Math.floor(Number(expiration)) : null, chunks);
    });
  }
  remove(key) {
    const sql = this.__init();
    key = String(key);
    sql.exec("DELETE FROM kv_chunk WHERE key = ?", key);
    sql.exec("DELETE FROM kv WHERE key = ?", key);
  }
  /** Keys in order after \`after\` with this prefix ({name, expiration?, metadata?}), and whether more follow. */
  keys(prefix, limit, after) {
    const sql = this.__has();
    if (!sql) return { keys: [], more: false };
    prefix = String(prefix || "");
    limit = Math.max(1, Math.min(Number(limit) || __KVL.listKeys, __KVL.listKeys));
    let q = "SELECT key, expiration, metadata FROM kv WHERE (expiration IS NULL OR expiration > ?)";
    const args = [Math.floor(Date.now() / 1000)];
    if (after !== null && after !== undefined) { q += " AND key > ?"; args.push(String(after)); }
    if (prefix) {
      q += " AND key >= ? AND substr(key, 1, length(?)) = ?";
      args.push(prefix, prefix, prefix);
      // An upper end, so the index stops after the prefix's keys: its last
      // character one higher (a character outside the BMP: none, the
      // substr check alone)
      const last = prefix.charCodeAt(prefix.length - 1);
      if (last < 0xd7ff) { q += " AND key < ?"; args.push(prefix.slice(0, -1) + String.fromCharCode(last + 1)); }
    }
    q += " ORDER BY key LIMIT ?";
    args.push(limit + 1);
    const rows = sql.exec(q, ...args).toArray();
    return {
      keys: rows.slice(0, limit).map((r) => {
        const k = { name: String(r.key) };
        if (r.expiration !== null && r.expiration !== undefined) k.expiration = Number(r.expiration);
        if (r.metadata !== null && r.metadata !== undefined) { try { k.metadata = JSON.parse(r.metadata); } catch (e) {} }
        return k;
      }),
      more: rows.length > limit
    };
  }
  /** Many keys at once (data import, importAppData): [[key, value, expiration, metadata], ...]. */
  writeMany(entries) {
    let n = 0;
    for (const e of Array.isArray(entries) ? entries.slice(0, 1000) : []) { this.write(e[0], e[1], e[2], e[3]); n++; }
    return n;
  }
  /** A large value in parts (data import, importAppData: one value never
   *  held whole): parts[i] is part n + i, each at most chunk bytes; n = 0
   *  starts the upload again. Then commit. */
  stage(upload, n, parts) {
    upload = String(upload);
    n = Math.floor(Number(n));
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(upload) || !(n >= 0) || !Array.isArray(parts) || parts.length > 8) throw new Error("KV stage: bad arguments.");
    const sql = this.__init();
    sql.exec("CREATE TABLE IF NOT EXISTS kv_part (upload TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (upload, n))");
    const at = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (n === 0) sql.exec("DELETE FROM kv_part WHERE upload = ?", upload);
      parts.forEach((p, i) => {
        const b = __bytes(p);
        if (b.byteLength > __KVL.chunk) throw new Error("KV stage: a part is at most " + __KVL.chunk + " bytes.");
        sql.exec("INSERT OR REPLACE INTO kv_part (upload, n, data, at) VALUES (?, ?, ?, ?)", upload, n + i, __blob(b), at);
      });
    });
    return n + parts.length;
  }
  /** The staged parts become the key's value (as write would store it in chunks) */
  commit(upload, key, expiration, metadata) {
    upload = String(upload);
    key = String(key);
    const sql = this.__init();
    const has = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv_part'").toArray().length > 0;
    const r = has ? sql.exec("SELECT COUNT(*) AS c, COALESCE(SUM(length(data)), 0) AS b, MAX(n) AS m FROM kv_part WHERE upload = ?", upload).toArray()[0] : { c: 0, b: 0, m: null };
    const count = Number(r.c);
    if (!count || Number(r.m) !== count - 1) throw new Error("KV commit: the value's parts aren't all there.");
    metadata = this.__check(key, Number(r.b), metadata);
    this.__sweep(sql);
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM kv_chunk WHERE key = ?", key);
      sql.exec("INSERT INTO kv_chunk (key, n, data) SELECT ?, n, data FROM kv_part WHERE upload = ? ORDER BY n", key, upload);
      sql.exec("INSERT INTO kv (key, value, metadata, expiration, chunks) VALUES (?, NULL, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, metadata = excluded.metadata, expiration = excluded.expiration, chunks = excluded.chunks", key, metadata, expiration ? Math.floor(Number(expiration)) : null, count);
      sql.exec("DELETE FROM kv_part WHERE upload = ?", upload);
    });
    return Number(r.b);
  }
  /** Expired keys go, 500 at a time, at most once an hour per instance;
   *  parts of an upload never committed, after a day. */
  __sweep(sql) {
    const now = Date.now();
    if (this.__swept && now - this.__swept < 3600000) return;
    this.__swept = now;
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kv_part'").toArray().length) sql.exec("DELETE FROM kv_part WHERE at < ?", now - 86400000);
    const gone = sql.exec("SELECT key, chunks FROM kv WHERE expiration <= ? LIMIT 500", Math.floor(now / 1000)).toArray();
    if (!gone.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const r of gone) {
        if (Number(r.chunks) > 0) sql.exec("DELETE FROM kv_chunk WHERE key = ?", r.key);
        sql.exec("DELETE FROM kv WHERE key = ?", r.key);
      }
    });
  }
}
`;
var KV_CLIENT_JS = `const __KVC = ${JSON.stringify(KV_LIMITS)};
function __kvKey(k, op) {
  const key = String(k);
  if (key === "") throw new TypeError("Key names must not be empty.");
  if (key === "." || key === "..") throw new TypeError('Illegal key name "' + key + '". Please use a different name.');
  const n = new TextEncoder().encode(key).byteLength;
  if (n > __KVC.keyBytes) throw new TypeError("KV " + op + " failed: 414 UTF-8 encoded length of " + n + " exceeds key length limit of " + __KVC.keyBytes + ".");
  return key;
}
function __kvType(o) {
  const t = o === undefined || o === null ? "text" : typeof o === "string" ? o : o.type === undefined ? "text" : o.type;
  if (!["text", "json", "arrayBuffer", "stream"].includes(t)) throw new TypeError('Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".');
  return t;
}
function __kvValue(v, t) {
  if (v === null || v === undefined) return null;
  if (t === "text") return v;
  if (t === "json") return JSON.parse(v);
  const b = v instanceof Uint8Array ? v : new Uint8Array(v);
  if (t === "arrayBuffer") return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return new Response(b).body;
}
async function __kvBody(value) {
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (value && typeof value.getReader === "function") {
    const reader = value.getReader();
    const parts = [];
    let n = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      const c = r.value instanceof Uint8Array ? r.value : new TextEncoder().encode(String(r.value));
      n += c.byteLength;
      if (n > __KVC.valueBytes) { try { reader.cancel(); } catch (e) {} throw new Error("KV PUT failed: 413 Value length of " + n + " exceeds limit of " + __KVC.valueBytes + "."); }
      parts.push(c);
    }
    const all = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.byteLength; }
    return all;
  }
  throw new TypeError("KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.");
}
function __b64u(s) { let out = ""; for (const b of new TextEncoder().encode(s)) out += String.fromCharCode(b); return btoa(out).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""); }
function __unb64u(s) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))); }
  catch (e) { throw new TypeError("KV LIST failed: 400 Invalid cursor."); }
}
function __kvOf(binding, name) {
  const call = (m, a) => binding.call(${JSON.stringify(KV_CLASS)}, name, m, a);
  const read = async (key, o, meta) => {
    const t = __kvType(o);
    if (Array.isArray(key)) {
      if (key.length > __KVC.bulkKeys) throw new TypeError("You can request a maximum of " + __KVC.bulkKeys + " keys.");
      if (t !== "text" && t !== "json") throw new TypeError('"' + t + '" is not a valid type for a bulk get: use "text" or "json".');
      const keys = key.map((k) => __kvKey(k, "GET_BULK"));
      const rows = keys.length ? await call("read", [keys, true]) : [];
      const out = new Map();
      keys.forEach((k, i) => {
        const r = rows[i];
        const v = r ? __kvValue(r[0], t) : null;
        out.set(k, meta ? { value: v, metadata: r ? r[1] : null } : v);
      });
      return out;
    }
    const rows = await call("read", [[__kvKey(key, "GET")], t === "text" || t === "json"]);
    const r = rows[0];
    const v = r ? __kvValue(r[0], t) : null;
    return meta ? { value: v, metadata: r ? r[1] : null, cacheStatus: null } : v;
  };
  return Object.freeze({
    get: (key, o) => read(key, o, false),
    getWithMetadata: (key, o) => read(key, o, true),
    async put(key, value, o) {
      key = __kvKey(key, "PUT");
      o = o || {};
      const now = Math.floor(Date.now() / 1000);
      let expiration = null;
      if (o.expiration !== undefined && o.expiration !== null) {
        const e = Number(o.expiration);
        if (!Number.isFinite(e) || e <= now) throw new Error("KV PUT failed: 400 Invalid expiration of " + o.expiration + ". Please specify integer greater than the current number of seconds since the UNIX epoch.");
        if (e < now + __KVC.minTtlSeconds) throw new Error("KV PUT failed: 400 Invalid expiration of " + o.expiration + ". Expiration times must be at least " + __KVC.minTtlSeconds + " seconds in the future.");
        expiration = Math.floor(e);
      }
      if (o.expirationTtl !== undefined && o.expirationTtl !== null) {
        const ttl = Number(o.expirationTtl);
        if (!Number.isFinite(ttl) || ttl < __KVC.minTtlSeconds) throw new Error("KV PUT failed: 400 Invalid expiration_ttl of " + o.expirationTtl + ". Expiration TTL must be at least " + __KVC.minTtlSeconds + ".");
        expiration = now + Math.floor(ttl);
      }
      let metadata = null;
      if (o.metadata !== undefined && o.metadata !== null) {
        metadata = JSON.stringify(o.metadata);
        const n = new TextEncoder().encode(metadata).byteLength;
        if (n > __KVC.metadataBytes) throw new Error("KV PUT failed: 413 Metadata length of " + n + " exceeds limit of " + __KVC.metadataBytes + ".");
      }
      const body = await __kvBody(value);
      const size = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
      if (size > __KVC.valueBytes) throw new Error("KV PUT failed: 413 Value length of " + size + " exceeds limit of " + __KVC.valueBytes + ".");
      await call("write", [key, body, expiration, metadata]);
    },
    async delete(key) {
      await call("remove", [__kvKey(key, "DELETE")]);
    },
    async list(o) {
      o = o || {};
      const limit = o.limit === undefined || o.limit === null ? __KVC.listKeys : Number(o.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > __KVC.listKeys) throw new TypeError("KV LIST failed: 400 Invalid key_count_limit of " + o.limit + ". Please specify an integer between 1 and " + __KVC.listKeys + ".");
      const after = o.cursor ? __unb64u(o.cursor) : null;
      const r = await call("keys", [o.prefix === undefined || o.prefix === null ? "" : String(o.prefix), limit, after]);
      const keys = r && Array.isArray(r.keys) ? r.keys : [];
      const out = { keys, list_complete: !(r && r.more), cacheStatus: null };
      if (r && r.more && keys.length) out.cursor = __b64u(keys[keys.length - 1].name);
      return out;
    }
  });
}
`;
var D1_CLASS = "__D1";
var D1_LIMITS = { resultBytes: 3e7, batchStatements: 1e4, bookmarkKey: "__d1_bookmark" };
var D1_PRAGMAS = [
  "table_list",
  "table_info",
  "table_xinfo",
  "index_list",
  "index_info",
  "index_xinfo",
  "quick_check",
  "foreign_key_check",
  "foreign_key_list",
  "case_sensitive_like",
  "ignore_check_constraints",
  "legacy_alter_table",
  "recursive_triggers",
  "reverse_unordered_selects",
  "foreign_keys",
  "defer_foreign_keys",
  "optimize"
];
var D1_STORE_JS = `const __D1L = ${JSON.stringify(D1_LIMITS)};
const __D1_PRAGMAS = ${JSON.stringify(D1_PRAGMAS)};
/** D1's own text (the runtime's): batch([...]) is the transaction */
const __D1_TXN = "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements. The JavaScript API is safer because it will automatically roll back on exceptions, and because it interacts correctly with Durable Objects' automatic atomic write coalescing.";
/** A statement's code for the checks: comments and '...' strings blanked,
 *  quoted names ("...", \`...\`, [...]) kept as they are, skipped whole (a
 *  quote or "--" inside one is part of the name). A string where SQLite
 *  takes a name (FROM '_openpolsia_served': __d1NamePos) that is a platform
 *  name is kept too, so the name check sees it. */
function __d1Code(s) {
  let out = "", shape = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"' || c === "\`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      for (; j < s.length; j++) { if (s[j] === close) { if (close !== "]" && s[j + 1] === close) { j++; continue; } break; } }
      if (c !== "'") { out += s.slice(i, j + 1); shape += " N "; }
      else {
        const body = s.slice(i + 1, j);
        out += /^_openpolsia_[A-Za-z0-9_$]*$/i.test(body) && __d1NamePos(shape) ? " " + body + " " : " ";
        shape += " S ";
      }
      i = j;
    } else if (c === "-" && s[i + 1] === "-") {
      const nl = s.indexOf("\\n", i);
      out += " ";
      shape += " ";
      i = nl < 0 ? s.length : nl - 1;
    } else if (c === "/" && s[i + 1] === "*") {
      const e = s.indexOf("*/", i + 2);
      out += " ";
      shape += " ";
      i = e < 0 ? s.length : e + 1;
    } else { out += c; shape += c; }
  }
  return out;
}
/** Whether a string after this code stands where SQLite reads a name
 *  (parse.y's nm: a table after FROM, JOIN, INTO, UPDATE, TABLE, ON, ...,
 *  after a "." or in a FROM list), not a value. shape: the code so far with
 *  quoted names and strings as N and S. */
function __d1NamePos(shape) {
  const t = shape.replace(/\\s+$/, "");
  const m = /(?:([A-Za-z_]+)|([.,]))$/.exec(t);
  if (!m) return false;
  if (m[2] === ".") return true;
  if (m[1]) return /^(FROM|JOIN|INTO|UPDATE|TABLE|EXISTS|INDEX|VIEW|TRIGGER|ON|REFERENCES|TO|BY|REPLACE|IGNORE|ABORT|FAIL|ROLLBACK|ANALYZE|REINDEX)$/i.test(m[1]);
  // ",": a name in a FROM list (FROM a, 'b'), a value elsewhere
  let depth = 0;
  for (let i = t.length - 1; i >= 0; i--) {
    const c = t[i];
    if (c === ")") depth++;
    else if (c === "(") { if (!depth) return false; depth--; }
    else if (!depth && /[A-Za-z]/.test(c) && !/[A-Za-z0-9_$]/.test(t[i - 1] || "")) {
      const w = (/^[A-Za-z]+/.exec(t.slice(i)) || [""])[0].toUpperCase();
      if (w === "FROM" || w === "JOIN") return true;
      if (["SELECT", "WHERE", "VALUES", "SET", "GROUP", "ORDER", "HAVING", "LIMIT", "RETURNING", "USING", "ON"].includes(w)) return false;
    }
  }
  return false;
}
/** Why D1 wouldn't run this SQL (its error text without the prefix), or null.
 *  A CREATE TRIGGER's body has statements of its own (split here at their
 *  ";"): each is checked like any statement, and the END that closes the
 *  body isn't a transaction's END. */
function __d1Refuse(q) {
  const list = __statements(String(q === undefined || q === null ? "" : q));
  let any = false, trigger = false;
  for (const st of list) {
    const code = __d1Code(st).trim();
    if (!code) continue;
    any = true;
    const w = (code.match(/^[A-Za-z]+/) || [""])[0].toUpperCase();
    if (trigger && w === "END") {
      trigger = false;
      if (/^END$/i.test(code)) continue;
    }
    if (/^CREATE\\s+(?:TEMP\\s+|TEMPORARY\\s+)?TRIGGER\\b/i.test(code)) trigger = true;
    if (["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"].includes(w)) return __D1_TXN;
    if (w === "ATTACH" || w === "DETACH" || w === "VACUUM") return "not authorized: SQLITE_AUTH";
    if (w === "PRAGMA") {
      const m = code.match(/^PRAGMA\\s+(?:(?:main|"main")\\s*\\.\\s*)?["\\[]?([A-Za-z_]+)/i);
      const name = m ? m[1].toLowerCase() : "";
      if (!__D1_PRAGMAS.includes(name) || (name === "optimize" && /\\(/.test(code))) return "not authorized: SQLITE_AUTH";
    }
    for (const m of code.matchAll(/\\bpragma_([A-Za-z_]+)\\s*\\(/gi)) if (!__D1_PRAGMAS.includes(m[1].toLowerCase())) return "not authorized: SQLITE_AUTH";
    if (/\\bload_extension\\s*\\(/i.test(code)) return "not authorized: SQLITE_AUTH";
    const own = code.match(/(?:^|[^A-Za-z0-9_$])((?:_cf_|_openpolsia_)[A-Za-z0-9_$]*)/i);
    if (own) return "access to " + own[1] + " is prohibited: SQLITE_AUTH";
  }
  return any ? null : "No SQL statements detected.";
}
/** A bound value as SQLite takes it (the binding sends D1's types: null,
 *  numbers, text, bytes) */
function __d1Param(v) {
  if (v instanceof ArrayBuffer) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice().buffer;
  return v;
}
function __d1Size(row) {
  let n = 8;
  for (const v of row) n += typeof v === "string" ? v.length : v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? v.byteLength : 8;
  return n;
}
function __d1Num(sql, q) {
  try { return Number(__rawExec(sql, q).toArray()[0].n) || 0; } catch (e) { return 0; }
}
function __d1Hex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function __d1Msg(e) {
  let t = "Error";
  try { t = String((e && e.message) || e); } catch (x) {}
  return t.replace(/^Error: /, "");
}
class __D1Store extends __DO {
  /** The bookmark's state, read once per instance */
  async __book() {
    if (this.__b) return this.__b;
    let v = null;
    try { v = await __rawCtx(this.ctx).storage.get(__D1L.bookmarkKey); } catch (e) {}
    this.__b = v && typeof v === "object" && Number.isFinite(v.seq) && typeof v.id === "string" ? { seq: v.seq, id: v.id } : { seq: 0, id: __d1Hex(16) };
    return this.__b;
  }
  __bm() {
    const b = this.__b;
    if (!b) return null;
    const h = (n) => Math.floor(n).toString(16).padStart(8, "0");
    return h(b.seq / 4294967296) + "-" + h(b.seq % 4294967296) + "-00000000-" + b.id;
  }
  __bump() {
    this.__b.seq++;
    try { Promise.resolve(__rawCtx(this.ctx).storage.put(__D1L.bookmarkKey, { seq: this.__b.seq, id: this.__b.id })).catch(() => {}); } catch (e) {}
  }
  /** One statement: its columns, rows (arrays) and meta */
  __one(s, onlyFirst, size) {
    const sql = this.ctx.storage.sql;
    const t0 = Date.now();
    const tc0 = __d1Num(sql, "SELECT total_changes() AS n");
    const lr0 = __d1Num(sql, "SELECT last_insert_rowid() AS n");
    let size0 = 0;
    try { size0 = Number(sql.databaseSize) || 0; } catch (e) {}
    const cur = sql.exec(String(s.sql), ...(Array.isArray(s.params) ? s.params : []).map(__d1Param));
    const columns = (cur && cur.columnNames) || [];
    const rows = [];
    const add = (r) => {
      size.n += __d1Size(r);
      if (size.n > __D1L.resultBytes) throw new Error("The query's result is larger than " + Math.round(__D1L.resultBytes / 1e6) + " MB: select fewer rows or columns (LIMIT): SQLITE_TOOBIG");
      rows.push(r);
    };
    if (cur && typeof cur.raw === "function") {
      for (const r of cur.raw()) { add(r); if (onlyFirst) break; }
    } else {
      for (const o of cur && typeof cur.toArray === "function" ? cur.toArray() : []) { add(columns.map((c) => o[c])); if (onlyFirst) break; }
    }
    let read = 0, written = 0;
    try { read = Number(cur.rowsRead) || 0; written = Number(cur.rowsWritten) || 0; } catch (e) {}
    // As D1: changes counts what triggers changed too (total_changes);
    // changed_db: rows changed, a new last row id or another size
    const changes = __d1Num(sql, "SELECT total_changes() AS n") - tc0;
    const lastRow = __d1Num(sql, "SELECT last_insert_rowid() AS n");
    let after = 0;
    try { after = Number(sql.databaseSize) || 0; } catch (e) {}
    const ms = Date.now() - t0;
    return {
      columns,
      rows,
      meta: { served_by: "firmkit-d1", served_by_primary: true, timings: { sql_duration_ms: ms }, duration: ms, changes, last_row_id: lastRow, changed_db: changes !== 0 || lastRow !== lr0 || after !== size0, size_after: after, rows_read: read, rows_written: written, total_attempts: 1 }
    };
  }
  /** prepare(...).run/all/first/raw and batch */
  async query(list, batch, first) {
    await this.__book();
    list = Array.isArray(list) ? list : [];
    if (list.length > __D1L.batchStatements) return { error: "D1_ERROR: A batch has at most " + __D1L.batchStatements + " statements.", bookmark: this.__bm() };
    for (const s of list) {
      const why = __d1Refuse(s && s.sql);
      if (why) return { error: "D1_ERROR: " + why, bookmark: this.__bm() };
    }
    const size = { n: 0 };
    const out = [];
    try {
      if (batch) this.ctx.storage.transactionSync(() => { for (const s of list) out.push(this.__one(s, false, size)); });
      // One statement (or several in one string: all or none, the last one's rows)
      else for (const s of list) out.push(this.ctx.storage.transactionSync(() => this.__one(s, !!first, size)));
    } catch (e) {
      return { error: "D1_ERROR: " + __d1Msg(e), bookmark: this.__bm() };
    }
    if (out.some((r) => r.meta.changed_db)) this.__bump();
    return { results: out, bookmark: this.__bm() };
  }
  /** exec(query): each line a statement (or several), all lines in one
   *  transaction: the first error rolls them all back */
  async execLines(lines) {
    await this.__book();
    lines = Array.isArray(lines) ? lines.map(String) : [];
    // Lines with only a -- comment are skipped, as on D1
    const run = lines.filter((l) => l.trim() && !/^\\s*--/.test(l));
    const fail = (why) => ({ error: "D1_EXEC_ERROR: Error in line 1: " + (lines[0] || "") + ": " + why, bookmark: this.__bm() });
    if (!run.length) return fail("No SQL statements detected.");
    for (const line of run) {
      const why = __d1Refuse(line);
      if (why) return fail(why);
    }
    const size = { n: 0 };
    let duration = 0, changed = false;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const line of run) {
          const r = this.__one({ sql: line, params: [] }, false, size);
          size.n = 0;
          duration += r.meta.duration;
          if (r.meta.changed_db) changed = true;
        }
      });
    } catch (e) {
      return fail(__d1Msg(e));
    }
    if (changed) this.__bump();
    return { count: run.length, duration, bookmark: this.__bm() };
  }
}
`;
var D1_CLIENT_JS = `function __d1Error(text) {
  text = String(text);
  const m = /^[A-Z0-9_]+: ([\\s\\S]*)$/.exec(text);
  return new Error(text, { cause: new Error(m ? m[1] : text) });
}
function __d1In(v) {
  const t = typeof v;
  if (t === "number" || t === "string") return v;
  if (t === "boolean") return v ? 1 : 0;
  if (t === "object") {
    if (v === null) return null;
    if (Array.isArray(v) && v.every((b) => typeof b === "number" && b >= 0 && b < 256)) return new Uint8Array(v).buffer;
    if (v instanceof ArrayBuffer) return v.slice(0);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice().buffer;
  }
  let shown = "";
  try { shown = String(v); } catch (e) { shown = t; }
  throw __d1Error("D1_TYPE_ERROR: Type '" + t + "' not supported for value '" + shown + "'");
}
function __d1Out(v) {
  if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
  if (ArrayBuffer.isView(v)) return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  return v;
}
function __d1Rows(r) {
  const cols = r.columns || [];
  return (r.rows || []).map((row) => {
    const o = {};
    for (let i = 0; i < cols.length; i++) o[cols[i]] = __d1Out(row[i]);
    return o;
  });
}
function __d1Result(r) {
  return { success: true, meta: r.meta, results: __d1Rows(r) };
}
class D1PreparedStatement {
  constructor(session, statement, params) {
    Object.defineProperty(this, "__s", { value: session });
    this.statement = statement;
    this.params = params || [];
  }
  bind(...values) {
    return new D1PreparedStatement(this.__s, this.statement, values.map(__d1In));
  }
  async first(columnName) {
    const rows = __d1Rows((await this.__s.__send([this], false, true))[0]);
    if (columnName !== undefined) {
      if (rows.length > 0 && rows[0][columnName] === undefined) throw new Error("D1_COLUMN_NOTFOUND: Column not found (" + columnName + ")", { cause: new Error("Column not found") });
      return rows.length ? (rows[0][columnName] === undefined ? null : rows[0][columnName]) : null;
    }
    return rows.length ? rows[0] : null;
  }
  async run() {
    return __d1Result((await this.__s.__send([this], false, false))[0]);
  }
  async all() {
    return __d1Result((await this.__s.__send([this], false, false))[0]);
  }
  async raw(options) {
    const r = (await this.__s.__send([this], false, false))[0];
    const rows = (r.rows || []).map((row) => row.map(__d1Out));
    return options && options.columnNames ? [r.columns || [], ...rows] : rows;
  }
}
class D1DatabaseSession {
  constructor(call, constraint) {
    Object.defineProperty(this, "__call", { value: call });
    Object.defineProperty(this, "__seen", { value: null, writable: true });
    Object.defineProperty(this, "__constraint", { value: constraint });
  }
  prepare(query) {
    return new D1PreparedStatement(this, String(query), []);
  }
  async batch(statements) {
    if (!Array.isArray(statements)) throw new TypeError("D1_ERROR: batch() takes an array of prepared statements.");
    if (!statements.length) return [];
    for (const s of statements) if (!(s instanceof D1PreparedStatement)) throw new TypeError("D1_ERROR: batch() takes prepared statements (db.prepare(...)).");
    return (await this.__send(statements, true, false)).map(__d1Result);
  }
  getBookmark() {
    return this.__seen;
  }
  async __send(statements, batch, first) {
    let r;
    try {
      r = await this.__call("query", [statements.map((s) => ({ sql: s.statement, params: s.params })), !!batch, !!first]);
    } catch (e) {
      const t = String((e && e.message) || e);
      throw __d1Error(/^D1_[A-Z_]+: /.test(t) ? t : "D1_ERROR: " + t);
    }
    if (r && typeof r.bookmark === "string" && (this.__seen === null || r.bookmark > this.__seen)) this.__seen = r.bookmark;
    if (!r || r.error) throw __d1Error(r ? r.error : "D1_ERROR: The database didn't answer.");
    return r.results;
  }
}
class D1Database {
  constructor(call) {
    Object.defineProperty(this, "__call", { value: call });
    Object.defineProperty(this, "__session", { value: new D1DatabaseSession(call, "first-unconstrained") });
  }
  prepare(query) {
    return this.__session.prepare(query);
  }
  batch(statements) {
    return this.__session.batch(statements);
  }
  async exec(query) {
    const lines = String(query === undefined || query === null ? "" : query).trim().split("\\n");
    let r;
    try {
      r = await this.__call("execLines", [lines]);
    } catch (e) {
      throw __d1Error("D1_EXEC_ERROR: " + String((e && e.message) || e));
    }
    if (!r || r.error) throw __d1Error(r ? r.error : "D1_EXEC_ERROR: The database didn't answer.");
    return { count: r.count, duration: r.duration };
  }
  async dump() {
    throw __d1Error("D1_DUMP_ERROR: dump() isn't available for this database (as on D1's current databases): read it with queryAppDb, or copy it with the move kit.");
  }
  /** withSession("first-primary" | "first-unconstrained" | a bookmark):
   *  every query goes to the one primary, so each is current */
  withSession(constraintOrBookmark) {
    if (constraintOrBookmark !== undefined && constraintOrBookmark !== null && typeof constraintOrBookmark !== "string") throw new TypeError("D1_ERROR: withSession() takes \\"first-primary\\", \\"first-unconstrained\\" or a bookmark (a string).");
    return new D1DatabaseSession(this.__call, constraintOrBookmark || "first-unconstrained");
  }
}
function __d1Of(binding, name) {
  return new D1Database((m, a) => binding.call(${JSON.stringify(D1_CLASS)}, name, m, a));
}
`;
var QUEUE_CLASS = "__Queue";
var QUEUE_LIMITS = {
  messageBytes: 128e3,
  batchMessages: 100,
  batchBytes: 256e3,
  maxDelaySeconds: 43200,
  retentionMs: 4 * 864e5,
  defaultBatchSize: 10,
  maxBatchSize: 100,
  defaultBatchTimeout: 5,
  maxBatchTimeout: 60,
  defaultRetries: 3,
  maxRetries: 100,
  rounds: 10,
  runMs: 3e4,
  noHandlerMs: 36e5,
  deadLetterWaitMs: 3e5,
  handlerMs: 3e5,
  busyRetryMs: 6e4,
  perApp: 20,
  maxConcurrency: 250,
  defaultShards: 8,
  maxShards: 32,
  leaseReserve: 50,
  widthCacheMs: 1e4,
  lagMs: 5e3,
  behindMs: 1e3,
  reportGapMs: 5e3,
  growGapMs: 1e4,
  growHeadroom: 1.25,
  drainMs: 2e4,
  backoffMaxS: 60,
  backlogCountMax: 1e5,
  shrinkAfterMs: 18e4
};
var QUEUE_STORE_JS = `const __QL = ${JSON.stringify(QUEUE_LIMITS)};
const __QC = __QUEUE_CONSUMERS__;
function __qBlob(u) { return u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? u.buffer : u.slice().buffer; }
function __qBytes(v) {
  if (v === null || v === undefined) return new Uint8Array(0);
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return new TextEncoder().encode(String(v));
}
/** The app's queue handler (export default { queue }, or a method queue of
 *  a WorkerEntrypoint class), called with this object's env; null: none. */
function __queueHandler(env) {
  const d = user.default;
  if (d && typeof d === "object" && typeof d.queue === "function") return (batch, ctx) => d.queue(batch, env, ctx);
  if (typeof d === "function" && d.prototype && typeof d.prototype.queue === "function") {
    return (batch, ctx) => {
      let inst;
      try { inst = new d(ctx, env); } catch (e) { inst = Object.create(d.prototype); inst.ctx = ctx; inst.env = env; }
      return inst.queue(batch);
    };
  }
  return null;
}
function __qText(e) {
  let text = "Error";
  try { text = __str(e); } catch (x) {}
  return text.length > 4000 ? text.slice(0, 4000) + "... (" + text.length + " characters)" : text;
}
/** Whether \`p\` is still running after \`ms\` (true) or ended (false).
 *  Checked by the clock at least every second, so it ends on time. */
function __qDeadline(p, ms) {
  const end = Date.now() + ms;
  return new Promise((resolve) => {
    let timer = null;
    const tick = () => {
      if (Date.now() >= end) return resolve(true);
      timer = setTimeout(tick, Math.min(1000, Math.max(1, end - Date.now())));
    };
    const done = () => { if (timer) clearTimeout(timer); resolve(false); };
    Promise.resolve(p).then(done, done);
    tick();
  });
}
function __qDelayOf(o) {
  if (!o || o.delaySeconds === undefined || o.delaySeconds === null) return null;
  const d = Number(o.delaySeconds);
  if (!Number.isFinite(d) || d < 0 || d > __QL.maxDelaySeconds) throw new RangeError("delaySeconds must be between 0 and " + __QL.maxDelaySeconds + " (12 hours).");
  return Math.floor(d);
}
/** A shard's object name: the queue's name, then "#" and its number (none for shard 0) */
function __qSplit(name) {
  const k = name.indexOf("#");
  return k < 0 ? { queue: name, shard: 0 } : { queue: name.slice(0, k), shard: Number(name.slice(k + 1)) || 0 };
}
/** The most shards a queue spreads over: its max_concurrency (else defaultShards), at most maxShards */
function __qMaxWidth(c) {
  return Math.max(1, Math.min(c && c.concurrency ? Number(c.concurrency) : __QL.defaultShards, __QL.maxShards));
}
/** The width the inflow needs, from what a behind shard measured
 *  ({ inflow, rate, backlog }: messages a second that came in and that it
 *  delivered, and what it holds): producers spread over \`width\` objects,
 *  so the queue takes inflow * width; each object delivers \`rate\`, of
 *  which the reporter's backlog needs its share to drain within drainMs
 *  (at least a quarter of it stays for new messages); growHeadroom to
 *  spare. Without a measurement (a shard of an older runtime, a handler
 *  that never ended): double. At most \`max\`. */
function __qTarget(width, max, info) {
  const rate = info && typeof info === "object" ? Number(info.rate) : NaN;
  const inflow = info && typeof info === "object" ? Number(info.inflow) : NaN;
  if (!(rate > 0) || !(inflow >= 0)) return Math.min(width * 2, max);
  const backlog = Math.max(Number(info.backlog) || 0, 0);
  const spare = Math.max(rate - backlog / (__QL.drainMs / 1000), rate / 4);
  return Math.min(Math.ceil((inflow * width * __QL.growHeadroom) / spare), max);
}
class __QueueStore extends __DO {
  /** The queue's name, and this object's shard (0: the queue's first object) */
  __q() { return __qSplit((this.__openpolsia && this.__openpolsia.name) || "").queue; }
  __shard() { return __qSplit((this.__openpolsia && this.__openpolsia.name) || "").shard; }
  /** In log lines: the queue, and the shard when not the first */
  __label() { const n = this.__shard(); return n ? this.__q() + " (shard " + n + ")" : this.__q(); }
  /** The delivery's own statements: unguarded, but their rows counted */
  __x(q, ...b) { return __trackCursor(__rawExec(this.ctx.storage.sql, q, ...b)); }
  /** The tables, or null before the first send (reads never write). */
  __has() {
    const sql = this.ctx.storage.sql;
    if (this.__ready) return sql;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'msg'").toArray().length) return null;
    this.__ready = true;
    return sql;
  }
  __init() {
    const sql = this.ctx.storage.sql;
    if (this.__ready) return sql;
    sql.exec("CREATE TABLE IF NOT EXISTS msg (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, body BLOB, type TEXT NOT NULL, enqueued_at INTEGER NOT NULL, visible_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE INDEX IF NOT EXISTS msg_visible ON msg (visible_at)");
    sql.exec("CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), seqs TEXT NOT NULL, at INTEGER NOT NULL)");
    this.__ready = true;
    return sql;
  }
  /** Messages from env.<binding>.send/sendBatch (QUEUE_CLIENT_JS) or
   *  another queue's dead letters: [{body, type, delay}], checked again. */
  async send(list) {
    if (!Array.isArray(list) || !list.length) return 0;
    if (list.length > __QL.batchMessages) throw new Error("Queue sendBatch failed: at most " + __QL.batchMessages + " messages at once.");
    const now = Date.now();
    const rows = list.map((m) => {
      const type = m && ["v8", "json", "text", "bytes"].includes(m.type) ? m.type : null;
      if (!type) throw new Error("Queue send failed: unknown content type.");
      const text = typeof m.body === "string";
      const body = text ? m.body : __qBytes(m.body);
      const size = text ? new TextEncoder().encode(body).byteLength : body.byteLength;
      if (size > __QL.messageBytes) throw new Error("Queue send failed: the message is " + size + " bytes; at most " + __QL.messageBytes + ".");
      const delay = Math.min(Math.max(Math.floor(Number(m.delay) || 0), 0), __QL.maxDelaySeconds);
      // A dead letter keeps its first enqueued_at: the 4 days count from
      // there (a chain of dead-letter queues ends then)
      const at = Number(m.at);
      const enqueued = Number.isFinite(at) && at > 0 && at <= now ? Math.floor(at) : now;
      return [crypto.randomUUID().replace(/-/g, ""), text ? body : body.byteLength ? __qBlob(body) : "", type, enqueued, now + delay * 1000];
    });
    const sql = this.__init();
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) sql.exec("INSERT INTO msg (id, body, type, enqueued_at, visible_at, attempts) VALUES (?, ?, ?, ?, ?, 0)", ...r);
    });
    this.__inflow = (this.__inflow || 0) + rows.length;
    // Stored: from here on the send succeeds (a producer that saw an error
    // would send it again: twice). The alarm when it can't be set: out of
    // subrequests, the AppHost sets it; else the next send or alarm does
    try {
      await this.__schedule(sql, false);
    } catch (e) {
      const text = __qText(e);
      if (__outOfCalls(text)) this.__spentNow();
      else console.warn("queue " + this.__label() + ": the alarm couldn't be set after a send (" + text.slice(0, 200) + "); the next send or alarm sets it.");
    }
    // Shard 0 tells producers the queue's width (they keep it widthCacheMs)
    const out = { sent: rows.length };
    try {
      if (this.__shard() === 0 && this.__consumer()) out.width = this.__width().width;
    } catch (e) {}
    return out;
  }
  /** Shard 0: the queue's width (qmeta), kept in memory; halved when no
   *  shard was behind for shrinkAfterMs. Before any change: 1. */
  __width() {
    if (!this.__m) {
      const has = this.__x("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'qmeta'").toArray().length;
      const r = has ? this.__x("SELECT width, changed_at FROM qmeta WHERE id = 1").toArray()[0] : null;
      const width = r ? Math.max(1, Number(r.width) || 1) : 1;
      // A restart counts as busy: no shrink before shrinkAfterMs from now
      this.__m = { width, changedAt: r ? Number(r.changed_at) || 0 : 0, busyAt: width > 1 ? Date.now() : 0 };
    }
    const m = this.__m;
    const now = Date.now();
    if (m.width > 1 && now - m.busyAt >= __QL.shrinkAfterMs && now - m.changedAt >= __QL.shrinkAfterMs) {
      const from = m.width;
      this.__setWidth(Math.max(1, Math.floor(m.width / 2)), now);
      console.log("queue " + this.__q() + ": no backlog for " + Math.round(__QL.shrinkAfterMs / 60000) + " minutes: new messages go to " + m.width + " object(s) (was " + from + ").");
    }
    return m;
  }
  __setWidth(width, now) {
    const m = this.__m;
    m.width = width;
    m.changedAt = now;
    this.__x("CREATE TABLE IF NOT EXISTS qmeta (id INTEGER PRIMARY KEY CHECK (id = 1), width INTEGER NOT NULL, changed_at INTEGER NOT NULL)");
    this.__x("INSERT OR REPLACE INTO qmeta (id, width, changed_at) VALUES (1, ?, ?)", width, now);
  }
  /** Shard 0, from a shard that is behind (also itself): no shrink for a
   *  while, and when new messages came in meanwhile (more: true) the width
   *  goes to what the inflow needs (__qTarget, from the shard's \`info\`;
   *  without it: doubled), at most every growGapMs, up to the consumer's
   *  max_concurrency (__qMaxWidth), keeping leaseReserve of the company's
   *  busy objects free. The width is the answer. */
  grow(more, info) {
    if (this.__shard() !== 0) return null;
    const c = this.__consumer();
    if (!c) return null;
    const m = this.__width();
    const now = Date.now();
    m.busyAt = now;
    const max = __qMaxWidth(c);
    if (more === true && m.width < max && now - m.changedAt >= __QL.growGapMs) {
      let target = __qTarget(m.width, max, info);
      if (target <= m.width) return m.width;
      // Each busy shard holds one of the company's busy objects: some stay
      // free for the rest of the company (its apps, crons, visitors)
      const host = this.__openpolsia && this.__openpolsia.host;
      const free = host && typeof host.leasesFree === "number" ? host.leasesFree : null;
      if (free !== null) target = Math.min(target, m.width + free - __QL.leaseReserve);
      if (target <= m.width) {
        if (!m.held) console.warn("queue " + this.__q() + ": a backlog, but only " + free + " of the company's busy Durable Objects are free: it stays on " + m.width + " object(s) for now.");
        m.held = true;
        return m.width;
      }
      m.held = false;
      const from = m.width;
      this.__setWidth(target, now);
      const i = info && typeof info === "object" && Number(info.rate) > 0 ? info : null;
      const why = i ? " (about " + Math.round(Number(i.inflow) * from) + " messages a second come in; one object delivers about " + Math.round(Number(i.rate)) + ")" : "";
      console.log("queue " + this.__q() + ": a backlog" + why + ": new messages go to " + m.width + " objects (was " + from + ").");
    }
    return m.width;
  }
  /** After an alarm's rounds: whether this shard is behind (2 batches
   *  ready, or the oldest ready message lagMs past its batch timeout) for
   *  longer than behindMs; then shard 0 hears it (grow), at most
   *  every reportGapMs, with whether new messages came in meanwhile and
   *  what it measured since it was behind or last said so: messages a
   *  second in (inflow) and delivered (rate), and its backlog. */
  async __pressure(sql, c) {
    const now = Date.now();
    const r = this.__due(sql, now, 2 * c.batchSize);
    const behind = r.n >= 2 * c.batchSize || (r.n > 0 && r.first !== null && now - r.first > c.timeout * 1000 + __QL.lagMs);
    if (!behind) {
      this.__behindSince = null;
      return;
    }
    if (!this.__behindSince) {
      this.__behindSince = now;
      this.__inflow = 0;
      this.__handled = 0;
      this.__windowAt = now;
      return;
    }
    // (r28: behindMs, not the batch timeout: what it measured says how
    // much to grow, and a backlog stored before the queue widened drains
    // at this one object's rate)
    if (now - this.__behindSince < __QL.behindMs) return;
    if (this.__reportedAt && now - this.__reportedAt < __QL.reportGapMs) return;
    // Out of subrequests: shard 0 hears it from the restarted instance
    if (this.__shard() !== 0 && this.__openpolsia && this.__openpolsia.spent) return;
    this.__reportedAt = now;
    const more = (this.__inflow || 0) > 0;
    const secs = Math.max(now - (this.__windowAt || this.__behindSince), 1) / 1000;
    const rate = (this.__handled || 0) / secs;
    const info = { inflow: (this.__inflow || 0) / secs, rate, backlog: this.__backlog(sql, now, c, rate) };
    this.__inflow = 0;
    this.__handled = 0;
    this.__windowAt = now;
    if (this.__shard() === 0) return void this.grow(more, info);
    const b = this.__openpolsia && this.__openpolsia.env && this.__openpolsia.env.__OBJECTS;
    if (!b) return;
    try {
      await b.call(${JSON.stringify(QUEUE_CLASS)}, this.__q(), "grow", [more, info]);
    } catch (e) {
      const text = __qText(e);
      // Out of subrequests: the restarted instance says it again
      if (__outOfCalls(text)) return void this.__spentNow("telling the queue's first object about its backlog");
      console.warn("queue " + this.__label() + ": couldn't tell the queue's first object about its backlog (" + text.slice(0, 200) + ").");
    }
  }
  /** The messages ready on this shard (r29: before, the span of all
   *  seqs, delayed messages and deleted ones' gaps too), counted only up to
   *  where more no longer changes __qTarget (its spare rate at the floor:
   *  backlog / drain >= 3/4 of the rate), at least 2 batches, at most
   *  backlogCountMax rows read. */
  __backlog(sql, now, c, rate) {
    const need = Math.ceil((Number(rate) || 0) * (__QL.drainMs / 1000) * 0.75) + 1;
    const limit = Math.min(Math.max(need, 2 * c.batchSize), __QL.backlogCountMax);
    return this.__due(sql, now, limit).n;
  }
  /** The consumer's settings (null: none in this app), and whether this
   *  sandbox's code has a handler (this.__handler). */
  __consumer() {
    const c = __QC[this.__q()];
    if (!c) return null;
    if (this.__handler === undefined) this.__handler = __queueHandler(this.env);
    return c;
  }
  /** Ready messages (counted up to \`limit\`), and when the first was ready. */
  __due(sql, now, limit) {
    const n = Number(sql.exec("SELECT COUNT(*) AS n FROM (SELECT 1 FROM msg WHERE visible_at <= ? LIMIT ?)", now, limit).toArray()[0].n) || 0;
    const first = sql.exec("SELECT MIN(visible_at) AS t FROM msg").toArray()[0];
    return { n, first: first && first.t !== null && first.t !== undefined ? Number(first.t) : null };
  }
  /** When the next alarm is due, or null (nothing waits). */
  __nextAt(sql, now) {
    const oldest = sql.exec("SELECT enqueued_at FROM msg ORDER BY seq LIMIT 1").toArray()[0];
    if (!oldest) return null;
    let at = Number(oldest.enqueued_at) + __QL.retentionMs;
    const c = this.__consumer();
    if (c && !this.__handler) at = Math.min(at, now + __QL.noHandlerMs);
    else if (c) {
      const r = this.__due(sql, now, c.batchSize);
      if (r.n >= c.batchSize) at = now;
      else if (r.first !== null) at = Math.min(at, r.first + c.timeout * 1000);
    }
    return Math.max(at, now);
  }
  /** Set the alarm for what is due next; unless forced, only when sooner
   *  than the one this instance set (each set is a request to the AppHost). */
  async __schedule(sql, force) {
    const now = Date.now();
    const at = this.__nextAt(sql, now);
    if (at === null) return;
    if (!force && this.__alarmAt && this.__alarmAt <= at && this.__alarmAt > now - 60000) return;
    await this.ctx.storage.setAlarm(at);
    this.__alarmAt = at;
  }
  /** This instance is out of subrequests: the answer says so (spent), and
   *  the AppHost restarts it once idle and sets its alarm. \`doing\`: the
   *  queue's own call that ran out (logged once per instance). */
  __spentNow(doing) {
    const first = !(this.__openpolsia && this.__openpolsia.spent) && !this.__spentSaid;
    if (this.__openpolsia) this.__openpolsia.spent = true;
    if (doing && first) {
      this.__spentSaid = true;
      console.warn("queue " + this.__label() + ": this object made its 1,000 subrequests (they add up over its life) while " + doing + "; it restarts in a moment and goes on (no message lost, no attempt counted).");
    }
  }
  async alarm() {
    this.__alarmAt = null;
    // Out of subrequests: nothing more from this instance (each batch would
    // fail, and count once more); the answer says spent, so the AppHost
    // sets the alarm again and restarts it once idle
    if (this.__openpolsia && this.__openpolsia.spent) return;
    try {
      await this.__alarm();
    } catch (e) {
      // The queue's own calls (its alarm, the first object, the dead-letter
      // queue) out of subrequests: not an error of the app's (r28; before,
      // an exception in appLogs and Cloudflare's retry). Messages in a
      // batch were settled by __deliver already.
      if (!__outOfCalls(__qText(e))) throw e;
      this.__spentNow("setting its next alarm");
    }
  }
  async __alarm() {
    // A delivery still runs in this instance (it ends by handlerMs): again later
    if (this.__running) {
      await this.ctx.storage.setAlarm(Date.now() + __QL.busyRetryMs);
      return;
    }
    const sql = this.__has();
    if (!sql) return;
    this.__running = true;
    this.__outOfCalls = false;
    try {
      this.__recover();
      this.__expire();
      const c = this.__consumer();
      if (c && !this.__handler) console.error("queue " + this.__label() + ": the code has no queue handler, so its messages wait (at most 4 days). Add async queue(batch, env, ctx) { ... } next to fetch in export default { ... }.");
      else if (c) {
        const t0 = Date.now();
        for (let round = 0; round < __QL.rounds && Date.now() - t0 < __QL.runMs; round++) {
          const now = Date.now();
          const r = this.__due(sql, now, c.batchSize);
          if (!r.n || (r.n < c.batchSize && r.first + c.timeout * 1000 > now + 25)) break;
          const rows = sql.exec("SELECT seq, id, body, type, enqueued_at, attempts FROM msg WHERE visible_at <= ? ORDER BY visible_at, seq LIMIT ?", now, c.batchSize).toArray();
          // Failed too often already (deliveries that never ended)
          const spent = rows.filter((m) => Number(m.attempts) > c.retries);
          if (spent.length) await this.__deadLetter(c, spent);
          if (this.__outOfCalls) break;
          const fresh = rows.filter((m) => Number(m.attempts) <= c.retries);
          if (fresh.length) await this.__deliver(c, fresh);
          if (this.__outOfCalls) break;
        }
        await this.__pressure(sql, c);
        if (this.__shard() === 0 && this.__m) this.__width();
      }
    } finally {
      this.__running = false;
    }
    // Out of subrequests, this instance can't set its alarm (a subrequest):
    // the answer says spent, and the AppHost sets it and restarts this
    // object once idle
    if (this.__openpolsia && this.__openpolsia.spent) return;
    await this.__schedule(sql, true);
  }
  /** A delivery that never ended (the object restarted): a failed attempt. */
  __recover() {
    const lease = this.__x("SELECT seqs FROM lease WHERE id = 1").toArray()[0];
    if (!lease) return;
    let seqs = [];
    try { seqs = JSON.parse(lease.seqs).map(Number).filter(Number.isInteger); } catch (e) {}
    this.ctx.storage.transactionSync(() => {
      for (const s of seqs) this.__x("UPDATE msg SET attempts = attempts + 1 WHERE seq = ?", s);
      this.__x("DELETE FROM lease");
    });
    if (seqs.length) console.warn("queue " + this.__label() + ": a delivery of " + seqs.length + " message(s) stopped before it ended (the consumer was restarted); it counts as a failed attempt.");
  }
  /** Messages older than 4 days go (as on Cloudflare), with a log line. */
  __expire() {
    const cut = Date.now() - __QL.retentionMs;
    const old = this.__x("SELECT enqueued_at FROM msg ORDER BY seq LIMIT 1").toArray()[0];
    if (!old || Number(old.enqueued_at) >= cut) return;
    const n = Number(this.__x("DELETE FROM msg WHERE seq IN (SELECT seq FROM msg WHERE enqueued_at < ? ORDER BY seq LIMIT 5000)", cut).rowsWritten) || 0;
    console.warn("queue " + this.__label() + ": " + (n || "some") + " message(s) were not consumed within 4 days and were deleted.");
  }
  __decode(m) {
    const t = String(m.type);
    if (t === "bytes") { const b = __qBytes(m.body); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
    const text = m.body === null || m.body === undefined ? "" : typeof m.body === "string" ? m.body : new TextDecoder().decode(__qBytes(m.body));
    if (t === "text") return text;
    if (t === "json") return JSON.parse(text);
    return __qDec(JSON.parse(text));
  }
  async __deliver(c, rows) {
    const name = this.__q();
    const label = this.__label();
    // The first delivery of this instance: its subrequests are all left
    const freshInstance = !this.__delivered;
    this.__delivered = true;
    // Messages handled while behind: the rate shard 0 hears (__pressure)
    this.__handled = (this.__handled || 0) + rows.length;
    this.__x("INSERT OR REPLACE INTO lease (id, seqs, at) VALUES (1, ?, ?)", JSON.stringify(rows.map((m) => Number(m.seq))), Date.now());
    // Durable before the app's code runs: a consumer that crashes the
    // object at once still has its attempt counted (__recover)
    try { if (typeof this.ctx.storage.sync === "function") await this.ctx.storage.sync(); } catch (e) {}
    // Each message's own decision (the first call wins), then the batch's
    const decided = new Map();
    let all = null;
    let closed = false;
    const items = [];
    const broken = [];
    for (const row of rows) {
      let body;
      try { body = this.__decode(row); } catch (e) { broken.push(row); continue; }
      const seq = Number(row.seq);
      const message = Object.freeze({
        id: String(row.id),
        timestamp: new Date(Number(row.enqueued_at)),
        body,
        attempts: Number(row.attempts) + 1,
        ack() { if (!closed && !decided.has(seq)) decided.set(seq, { ack: true }); },
        retry(o) { const delay = __qDelayOf(o); if (!closed && !decided.has(seq)) decided.set(seq, { ack: false, delay }); }
      });
      items.push({ row, seq, message });
    }
    const batch = Object.freeze({
      queue: name,
      messages: Object.freeze(items.map((i) => i.message)),
      ackAll() { if (!closed && !all) all = { ack: true }; },
      retryAll(o) { const delay = __qDelayOf(o); if (!closed && !all) all = { ack: false, delay }; }
    });
    let error = null;
    // Out of subrequests in the handler or its waitUntil work (r28: also
    // there; before, a waitUntil's was only an exception and the batch
    // acked). ranOut: a waitUntil's, also next to the handler's own error
    // (r29: before, that one was neither logged nor marked)
    let outOfCalls = false;
    let ranOut = false;
    if (items.length) {
      const pending = [];
      const ctx = { waitUntil(p) { pending.push(Promise.resolve(p)); }, passThroughOnException() {}, props: {} };
      const work = (async () => {
        try {
          await this.__handler(batch, ctx);
        } catch (e) {
          error = e;
        }
        // Work handed to ctx.waitUntil ends within the delivery; a failure
        // there is logged (the batch's outcome is the handler's, as on
        // Cloudflare), unless it ran out of subrequests: then the batch
        // failed (the work it needed didn't happen)
        while (pending.length) {
          for (const r of await Promise.allSettled(pending.splice(0))) {
            if (r.status !== "rejected") continue;
            const text = __qText(r.reason);
            if (__outOfCalls(text)) { ranOut = true; if (!error) error = r.reason; continue; }
            try { __push("exception", "queue " + label + ": waitUntil: " + text); } catch (x) {}
          }
        }
      })();
      // At most handlerMs: past it the batch counts as failed (what was
      // acked before stays acked), and later ack()/retry() calls do nothing
      const late = await __qDeadline(work, __QL.handlerMs);
      closed = true;
      if (late && !error) error = new Error("the queue handler (with its waitUntil work) didn't finish within " + __QL.handlerMs / 60000 + " minutes: the batch counts as a failed attempt.");
      const errorOutOfCalls = !!error && __outOfCalls(__qText(error));
      outOfCalls = ranOut || errorOutOfCalls;
      // (out of subrequests: the line below says it, not an exception; the
      // handler's own other error still is one)
      if (error && !errorOutOfCalls) { try { __push("exception", "queue " + label + ": " + __qText(error)); } catch (x) {} }
    }
    const now = Date.now();
    const gone = [], again = [], spent = [...broken];
    if (broken.length) console.error("queue " + label + ": " + broken.length + " message(s) couldn't be read back.");
    // The object ran out of subrequests (they add up over an instance's
    // life): when this instance delivered before, other batches may have
    // used them up, so it isn't an attempt (what the handler decided itself
    // stands; the rest runs again once it restarted); in a fresh instance
    // the batch itself needs too many: a failed attempt, retried with a
    // backoff (retry_delay, else 2, 4, 8 ... seconds, at most backoffMaxS)
    // up to max_retries, then the dead-letter queue. Either way this
    // instance delivers nothing more
    let skip = false;
    if (outOfCalls) {
      this.__outOfCalls = true;
      this.__spentNow();
      skip = !freshInstance;
      if (skip) console.warn("queue " + label + ": this object made its 1,000 subrequests (they add up over its life), so the batch isn't counted as an attempt; it restarts and the batch runs again.");
      else console.error("queue " + label + ": the queue handler ran out of subrequests in a fresh object (at most 1,000 per object): the batch counts as a failed attempt (retried up to max_retries " + c.retries + ", then " + (c.dlq ? "the dead-letter queue " + c.dlq : "deleted") + "). Make fewer calls per batch (a smaller max_batch_size).");
    }
    for (const { row, seq } of items) {
      if (skip && !decided.has(seq) && !all) continue;
      const d = decided.get(seq) || all || (error ? { ack: false, delay: null } : { ack: true });
      if (d.ack) gone.push(seq);
      else if (Number(row.attempts) + 1 > c.retries) spent.push(row);
      else {
        const backoff = outOfCalls && !c.retryDelay ? Math.min(2 ** (Number(row.attempts) + 1), __QL.backoffMaxS) : c.retryDelay || 0;
        again.push([now + (d.delay !== null && d.delay !== undefined ? d.delay : backoff) * 1000, seq]);
      }
    }
    this.ctx.storage.transactionSync(() => {
      for (const s of gone) this.__x("DELETE FROM msg WHERE seq = ?", s);
      for (const [at, s] of again) this.__x("UPDATE msg SET attempts = attempts + 1, visible_at = ? WHERE seq = ?", at, s);
      this.__x("DELETE FROM lease");
    });
    if (spent.length) await this.__deadLetter(c, spent);
  }
  /** Messages that failed max_retries + 1 times: to the dead-letter queue,
   *  or dropped. When that queue can't take them now, they wait here. */
  async __deadLetter(c, rows) {
    const name = this.__label();
    const seqs = rows.map((m) => Number(m.seq));
    const tries = c.retries + 1;
    if (c.dlq) {
      const b = this.__openpolsia && this.__openpolsia.env && this.__openpolsia.env.__OBJECTS;
      let done = 0;
      try {
        if (!b) throw new Error("no binding");
        for (let i = 0; i < rows.length; i += __QL.batchMessages) {
          const part = rows.slice(i, i + __QL.batchMessages);
          await __qSendTo(b, c.dlq, part.map((m) => ({ body: m.body === null || m.body === undefined ? "" : m.body, type: String(m.type), delay: 0, at: Number(m.enqueued_at) })));
          // Taken: gone from here (a failure after this part doesn't send it twice)
          this.ctx.storage.transactionSync(() => { for (const m of part) this.__x("DELETE FROM msg WHERE seq = ?", Number(m.seq)); });
          done += part.length;
        }
      } catch (e) {
        const text = __qText(e);
        const left = seqs.slice(done);
        // Out of subrequests: they stay ready, and the restarted instance
        // sends them; else they wait deadLetterWaitMs. Either way they go
        // to the dead-letter queue then, not to the handler once more
        const oc = __outOfCalls(text);
        const at = oc ? Date.now() : Date.now() + __QL.deadLetterWaitMs;
        this.ctx.storage.transactionSync(() => { for (const s of left) this.__x("UPDATE msg SET attempts = MAX(attempts, ?), visible_at = ? WHERE seq = ?", tries, at, s); });
        if (oc) {
          this.__outOfCalls = true;
          this.__spentNow("sending " + left.length + " message(s) to the dead-letter queue " + c.dlq);
          return;
        }
        console.error("queue " + name + ": " + left.length + " message(s) failed " + tries + " time(s), but the dead-letter queue " + c.dlq + " didn't take them (" + text.slice(0, 300) + "); trying again in " + __QL.deadLetterWaitMs / 60000 + " minutes.");
        return;
      }
    } else this.ctx.storage.transactionSync(() => { for (const s of seqs) this.__x("DELETE FROM msg WHERE seq = ?", s); });
    console.warn("queue " + name + ": " + rows.length + " message(s) failed " + tries + " time(s) (max_retries " + c.retries + ")" + (c.dlq ? " and went to the dead-letter queue " + c.dlq + "." : " and were deleted (no dead_letter_queue)."));
  }
}
`;
var QUEUE_CLIENT_JS = `const __QLC = ${JSON.stringify(QUEUE_LIMITS)};
function __qEnc(v, seen) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) && !Object.is(v, -0) ? v : { $n: String(v) };
  if (v === undefined) return { $u: 1 };
  if (typeof v === "bigint") return { $i: v.toString() };
  if (typeof v !== "object") throw new TypeError("Queue send failed: a " + typeof v + " can't be sent in a message (send plain data).");
  if (seen.has(v)) throw new TypeError("Queue send failed: the message body refers to itself; send plain data.");
  seen.add(v);
  try {
    if (v instanceof Date) return { $d: v.getTime() };
    if (v instanceof ArrayBuffer) return { $b: __b64e(v) };
    if (ArrayBuffer.isView(v)) return { $t: v.constructor.name, $b: __b64e(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) };
    if (v instanceof RegExp) return { $r: [v.source, v.flags] };
    if (v instanceof Error) return { $e: [String(v.name || "Error"), String(v.message || ""), String(v.stack || "")] };
    if (Array.isArray(v)) return v.map((x) => __qEnc(x, seen));
    if (v instanceof Map) return { $m: [...v].map(([k, x]) => [__qEnc(k, seen), __qEnc(x, seen)]) };
    if (v instanceof Set) return { $s: [...v].map((x) => __qEnc(x, seen)) };
    // Any other object (a class instance too, as structured clone does): its own fields
    const o = {};
    for (const k of Object.keys(v)) o[k] = __qEnc(v[k], seen);
    return { $o: o };
  } finally { seen.delete(v); }
}
/** The typed arrays a "v8" body may hold (any other name: its bytes as an ArrayBuffer) */
const __Q_VIEWS = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array };
function __qDec(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(__qDec);
  if ("$o" in v) { const o = {}; for (const k of Object.keys(v.$o)) o[k] = __qDec(v.$o[k]); return o; }
  if ("$n" in v) return Number(v.$n);
  if ("$u" in v) return undefined;
  if ("$i" in v) return BigInt(v.$i);
  if ("$d" in v) return new Date(v.$d);
  if ("$e" in v) { const C = { TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError }[v.$e[0]] || Error; const e = new C(v.$e[1]); try { e.stack = v.$e[2]; } catch (x) {} return e; }
  if ("$t" in v) { const b = __b64d(v.$b).buffer; const C = __Q_VIEWS[v.$t]; if (v.$t === "DataView") return new DataView(b); return C ? new C(b) : b; }
  if ("$b" in v) return __b64d(v.$b).buffer;
  if ("$r" in v) return new RegExp(v.$r[0], v.$r[1]);
  if ("$m" in v) return new Map(v.$m.map(([k, x]) => [__qDec(k), __qDec(x)]));
  if ("$s" in v) return new Set(v.$s.map(__qDec));
  return v;
}
function __qDelay(raw, fallback, op) {
  if (raw === undefined || raw === null) return fallback;
  const d = Number(raw);
  if (!Number.isFinite(d) || d < 0 || d > __QLC.maxDelaySeconds) throw new RangeError("Queue " + op + " failed: delaySeconds must be between 0 and " + __QLC.maxDelaySeconds + " (12 hours).");
  return Math.floor(d);
}
/** One message as the queue's object takes it ({body, type, delay}), and its size. */
function __qMsg(body, o, delay, op) {
  o = o || {};
  const type = o.contentType === undefined || o.contentType === null ? "v8" : o.contentType;
  let data;
  if (type === "text") {
    if (typeof body !== "string") throw new TypeError("Queue " + op + ' failed: a "text" message body must be a string.');
    data = body;
  } else if (type === "bytes") {
    if (body instanceof ArrayBuffer) data = new Uint8Array(body.slice(0));
    else if (ArrayBuffer.isView(body)) data = new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
    else throw new TypeError("Queue " + op + ' failed: a "bytes" message body must be an ArrayBuffer or a typed array.');
  } else if (type === "json") {
    data = JSON.stringify(body);
    if (data === undefined) throw new TypeError("Queue " + op + ' failed: a "json" message body must be JSON (not undefined or a function).');
  } else if (type === "v8") {
    data = JSON.stringify(__qEnc(body, new Set()));
  } else throw new TypeError("Queue " + op + " failed: unknown contentType " + JSON.stringify(String(type)) + ': use "text", "bytes", "json" or "v8".');
  const size = typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
  if (size > __QLC.messageBytes) throw new Error("Queue " + op + " failed: the message is " + size + " bytes; at most " + __QLC.messageBytes + " (128 KB). Put large data in env.FILES or a KV namespace and send its key.");
  return { m: { body: data, type, delay: __qDelay(o.delaySeconds, delay, op) }, size };
}
/** Producers' knowledge of each queue's width (shard 0 says it with each
 *  answer): kept widthCacheMs, then one send asks shard 0 again while the
 *  others go on with what was known. */
const __qWidths = new Map();
/** A shard's refusal before anything was stored (busy, the company's busy
 *  objects, the budget, the object limit or write guards): shard 0 may
 *  take the list instead. Any other error may come after the insert:
 *  sending again could store it twice, so it goes to the app. */
function __qRefused(e) {
  const t = String((e && e.message) || e || "");
  return /busy right now|Durable Objects busy at once|monthly budget is reached|writes too fast|database is full|\\{"error"/.test(t);
}
/** Send a list ([{body, type, delay, at?}], checked) to one of the queue's
 *  objects: a random shard below its width; shard 0 when that one refuses
 *  (a shard is an object: the company's object limits apply). */
async function __qSendTo(binding, queue, list) {
  const QC = ${JSON.stringify(QUEUE_CLASS)};
  let w = __qWidths.get(queue);
  if (!w) {
    w = { width: 1, at: 0, asking: false };
    __qWidths.set(queue, w);
  }
  const ask = !w.asking && Date.now() - w.at >= __QLC.widthCacheMs;
  const i = !ask && w.width > 1 ? Math.floor(Math.random() * w.width) : 0;
  if (i > 0) {
    try {
      return await binding.call(QC, queue + "#" + i, "send", [list]);
    } catch (e) {
      if (!__qRefused(e)) throw e;
    }
  }
  if (ask) w.asking = true;
  try {
    const r = await binding.call(QC, queue, "send", [list]);
    if (r && typeof r === "object" && Number.isInteger(r.width) && r.width >= 1) {
      w.width = r.width;
      w.at = Date.now();
    }
    return r;
  } finally {
    if (ask) w.asking = false;
  }
}
function __queueOf(binding, queue, delay) {
  const call = (list) => __qSendTo(binding, queue, list);
  return Object.freeze({
    async send(body, o) {
      await call([__qMsg(body, o, delay, "send").m]);
    },
    async sendBatch(messages, o) {
      if (!messages || typeof messages[Symbol.iterator] !== "function") throw new TypeError("Queue sendBatch failed: give a list of {body, contentType?, delaySeconds?}.");
      const all = [...messages];
      if (all.length > __QLC.batchMessages) throw new Error("Queue sendBatch failed: " + all.length + " messages; at most " + __QLC.batchMessages + " at once.");
      const d = __qDelay(o && o.delaySeconds, delay, "sendBatch");
      let total = 0;
      const list = all.map((x) => {
        if (!x || typeof x !== "object" || !("body" in x)) throw new TypeError("Queue sendBatch failed: each message is {body, contentType?, delaySeconds?}.");
        const r = __qMsg(x.body, x, d, "sendBatch");
        total += r.size;
        return r.m;
      });
      if (total > __QLC.batchBytes) throw new Error("Queue sendBatch failed: the messages are " + total + " bytes together; at most " + __QLC.batchBytes + " (256 KB) a batch.");
      if (list.length) await call(list);
    }
  });
}
`;
var MAX_STREAM_BYTES = 100 * 1024 * 1024;
var R2_JS = `function __r2Of(files, bucket) {
  const pre = "r2/" + bucket + "/";
  const meta = (f, key) => ({
    key, version: String(f.etag || ""), size: Number(f.size) || 0, etag: String(f.etag || "").replace(/"/g, ""), httpEtag: String(f.etag || ""),
    uploaded: new Date(f.uploaded || Date.now()), httpMetadata: f.contentType ? { contentType: f.contentType } : {}, customMetadata: {}, checksums: {}, storageClass: "Standard",
    writeHttpMetadata(h) { if (f.contentType) h.set("content-type", f.contentType); }
  });
  const withBody = (f, key) => {
    let used = false;
    const take = () => { if (used) throw new TypeError("Body has already been used."); used = true; return new Response(f.body); };
    return Object.assign(meta(f, key), {
      body: f.body, get bodyUsed() { return used; }, range: f.range,
      arrayBuffer: () => take().arrayBuffer(), text: () => take().text(), json: () => take().json(), blob: () => take().blob()
    });
  };
  const typeOf = (o) => {
    const h = o && o.httpMetadata;
    const t = !h ? null : typeof h.get === "function" ? h.get("content-type") : h.contentType;
    return t ? String(t) : undefined;
  };
  return Object.freeze({
    async head(key) { const f = await files.head(pre + String(key)); return f ? meta(f, String(key)) : null; },
    async get(key, o) {
      const r = o && o.range && typeof o.range === "object" && typeof o.range.get !== "function" ? o.range : undefined;
      const f = await files.get(pre + String(key), r ? { range: r } : undefined);
      return f ? withBody(f, String(key)) : null;
    },
    async put(key, value, o) {
      if (o && o.onlyIf) throw new Error("R2 put: onlyIf (conditional writes) isn't supported here.");
      let body = value === null || value === undefined ? "" : value;
      // A stream of unknown length is read first (env.FILES needs the size),
      // up to a file's limit
      if (body && typeof body.getReader === "function") {
        const reader = body.getReader();
        const parts = [];
        let n = 0;
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          n += r.value.byteLength;
          if (n > ${MAX_STREAM_BYTES}) { try { reader.cancel(); } catch (e) {} throw new Error("R2 put: a file can be at most ${MAX_STREAM_BYTES / 1048576} MB."); }
          parts.push(r.value);
        }
        body = new Uint8Array(n);
        let at = 0;
        for (const p of parts) { body.set(p, at); at += p.byteLength; }
      }
      const f = await files.put(pre + String(key), body, { contentType: typeOf(o) });
      return meta(f, String(key));
    },
    async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) await files.delete(pre + String(k)); },
    async list(o) {
      o = o || {};
      const prefix = o.prefix ? String(o.prefix) : "";
      if (o.delimiter !== undefined && o.delimiter !== "/") throw new Error('R2 list: only the delimiter "/" is supported here.');
      const r = await files.list({ prefix: pre + prefix, cursor: o.cursor || undefined, limit: o.limit || 1000, folders: o.delimiter === "/" });
      const rel = (p) => String(p).slice(pre.length);
      const out = {
        objects: (r.files || []).filter((f) => rel(f.path).startsWith(prefix)).map((f) => meta(f, rel(f.path))),
        truncated: !!r.truncated,
        delimitedPrefixes: (r.folders || []).map(rel).filter((p) => p.startsWith(prefix))
      };
      if (r.truncated && r.cursor) out.cursor = r.cursor;
      return out;
    }
  });
}
`;
var BIND_CTX_JS = `function __bindCtx(request, ctx) {
  try { (globalThis[Symbol.for("openpolsia.ctx")] ||= new WeakMap()).set(request, ctx); } catch (e) {}
}`;
var CTX_CACHE_JS = `function __ctxCache(ctx, env) {
  const b = env && env.${CACHE_BINDING};
  if (!b || !ctx) return;
  const purge = async (o) => {
    if (!o || !(o.purgeEverything || (Array.isArray(o.tags) && o.tags.length) || (Array.isArray(o.pathPrefixes) && o.pathPrefixes.length))) throw new TypeError("Name what to purge: tags, pathPrefixes or purgeEverything: true.");
    return b.purge();
  };
  try { Object.defineProperty(ctx, "cache", { value: Object.freeze({ purge, invalidate: purge }), configurable: true }); } catch (e) {}
}`;
function cachesModuleSource() {
  return `import * as cw from "cloudflare:workers";
const binding = () => {
  const b = cw.env && cw.env.${CACHE_BINDING};
  if (!b) throw new Error("The Cache API isn't available here.");
  return b;
};
const requestOf = (r) => (r instanceof Request ? r : new Request(r));
class Cache {
  #name;
  constructor(name) { this.#name = name; }
  async match(request, options) {
    const r = requestOf(request);
    if (r.method !== "GET" && !(options && options.ignoreMethod)) return undefined;
    return (await binding().match(this.#name, r.url, [...r.headers])) || undefined;
  }
  async put(request, response) {
    const r = requestOf(request);
    if (r.method !== "GET") throw new TypeError("Cannot cache response to non-GET request.");
    if (!(response instanceof Response)) throw new TypeError("cache.put() takes a Response.");
    if (response.status === 206) throw new TypeError("Cannot cache response to a range request (206 Partial Content).");
    if (/(^|,)\\s*\\*\\s*(,|$)/.test(response.headers.get("vary") || "")) throw new TypeError("Cannot cache response with 'Vary: *' header.");
    if (response.bodyUsed) throw new TypeError("Body has already been used. It can only be used once. Use tee() first if you need to read it twice.");
    await binding().put(this.#name, r.url, [...r.headers], response);
  }
  async delete(request, options) {
    const r = requestOf(request);
    if (r.method !== "GET" && !(options && options.ignoreMethod)) return false;
    return binding().delete(this.#name, r.url);
  }
}
const caches = Object.freeze({ default: new Cache(null), open: async (name) => new Cache(String(name)) });
Object.defineProperty(globalThis, "caches", { value: caches, configurable: true, writable: true, enumerable: true });
`;
}
var TIMING_JS = `function __timed(request, env) {
  if (!request.headers.has("${TIMING_HEADER}")) return null;
  const h = new Headers(request.headers);
  h.delete("${TIMING_HEADER}");
  const t = { at: Date.now(), n: 0, ms: 0, first: [], request: new Request(request, { headers: h }), env };
  const b = env && env.__OBJECTS;
  if (!b) return t;
  const timed = async (cls, name, method, args) => {
    const first = t.n++ === 0, at = Date.now();
    let parts = [];
    try {
      const r = await b.callTimed(cls, name, method, args);
      parts = r.parts;
      return r.value;
    } finally {
      const ms = Date.now() - at;
      t.ms += ms;
      if (first) t.first = [ms].concat(parts);
    }
  };
  // The app's own classes: Cloudflare's RPC promise as it is. The app may
  // chain calls on it, and watching it (then) would keep an error nobody
  // catches out of the app's log
  t.env = Object.assign({}, env, { __OBJECTS: {
    fetch: (r) => b.fetch(r),
    call: (cls, name, method, args) => ${JSON.stringify([KV_CLASS, D1_CLASS, QUEUE_CLASS])}.includes(cls) ? timed(cls, name, method, args) : b.call(cls, name, method, args)
  } });
  return t;
}
function __timedEnd(t, res) {
  if (t) { try { res.headers.set("${TIMING_HEADER}", [t.at, Date.now() - t.at, t.n, t.ms].concat(t.first).join(",")); } catch (e) {} }
  return res;
}
`;
var PLAIN_MAIN_JS = `const target = user.default;
__CTX_CACHE__
${TIMING_JS}${BIND_CTX_JS}
let Main;
if (typeof target === "function") {
  Main = class extends target {
    // A WorkerEntrypoint is made per request: env.FILES counted per request
    constructor(ctx, env) { __ctxCache(ctx, env); super(ctx, __envFor(env)); }
    async fetch(request) {
      __bindCtx(request, this.ctx);
      if (request.headers.get("${OP_HEADER}") === "${SCHEDULED_OP}") return __scheduled(request, typeof this.scheduled === "function" ? (event) => this.scheduled(event) : null);
      // (its env was made before the request: no calls in the numbers)
      const t = __timed(request, null);
      if (t) request = t.request;
      let res;
      try { res = await super.fetch(request); } catch (e) { return __crash(e); }
      return __timedEnd(t, __withLogs(res));
    }
  };
} else {
  Main = {
    async fetch(request, env, ctx) {
      const t = __timed(request, env);
      if (t) request = t.request;
      const e = __envFor(t ? t.env : env);
      __ctxCache(ctx, env);
      if (request.headers.get("${OP_HEADER}") === "${SCHEDULED_OP}") return __scheduled(request, target && typeof target.scheduled === "function" ? (event, waitUntil) => target.scheduled(event, e, { waitUntil, passThroughOnException() {}, props: ctx && ctx.props, cache: ctx && ctx.cache }) : null);
      let res;
      try {
        if (!target || typeof target.fetch !== "function") throw new Error("index.js has no fetch handler: export default { async fetch(request) { ... } }");
        __bindCtx(request, ctx);
        res = await target.fetch(request, e, ctx);
      } catch (err) { return __crash(err); }
      return __timedEnd(t, __withLogs(res));
    }
  };
}
export default Main;
`;
function wrapperSource(o) {
  const classes = o.classes.filter((c) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c) && c !== "default" && c !== "Main");
  const envName = (n) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n) && n !== "OBJECTS" && n !== "__OBJECTS" && n !== "FILES";
  const aliases = {};
  for (const [name, cls] of Object.entries(o.aliases || {})) if (classes.includes(cls) && envName(name)) aliases[name] = cls;
  const kv = classes.includes(KV_CLASS) ? (o.kv || []).filter((n) => envName(n) && !(n in aliases)) : [];
  const d1 = classes.includes(D1_CLASS) ? (o.d1 || []).filter((n) => envName(n) && !(n in aliases) && !kv.includes(n)) : [];
  const r2 = {};
  for (const [name, bucket] of Object.entries(o.r2 || {})) if ((envName(name) || name === "FILES") && !(name in aliases) && !kv.includes(name) && !d1.includes(name) && /^[a-z0-9-]{3,63}$/.test(bucket)) r2[name] = bucket;
  const queues = classes.includes(QUEUE_CLASS) ? o.queues || {} : {};
  const producers = {};
  for (const [name, p] of Object.entries(queues.producers || {})) if (envName(name) && !(name in aliases) && !kv.includes(name) && !d1.includes(name) && !(name in r2)) producers[name] = p;
  const own = (c) => c === KV_CLASS ? "__KVStore" : c === D1_CLASS ? "__D1Store" : c === QUEUE_CLASS ? "__QueueStore" : `user.${c}`;
  const usesDO = classes.includes(KV_CLASS) || classes.includes(D1_CLASS) || classes.includes(QUEUE_CLASS);
  return `${o.caches ? `import ${JSON.stringify("./" + CACHES_MODULE)};
` : ""}import * as user from ${JSON.stringify("./" + (o.entry || "index.js"))};
${o.scriptPath ? `import * as __script from ${JSON.stringify("./" + o.scriptPath)};` : "const __script = null;"}
import { DurableObject as __DO } from "cloudflare:workers";
${classes.includes(KV_CLASS) ? `${KV_STORE_JS}
${KV_CLIENT_JS}` : ""}
${classes.includes(D1_CLASS) ? `${D1_STORE_JS}
${D1_CLIENT_JS}` : ""}
${classes.includes(QUEUE_CLASS) ? `${QUEUE_STORE_JS.replace("__QUEUE_CONSUMERS__", () => JSON.stringify(queues.consumers || {}))}
${QUEUE_CLIENT_JS}` : ""}
${Object.keys(r2).length ? R2_JS : ""}
${LOG_CAPTURE_JS}
${SCHEDULED_JS}
${SCRIPT_OPS_JS}
${MOVE_OPS_JS}
const LIMIT = ${o.soft}, HARD = ${o.hard};
const ROLLBACK = new Error("rollback");
function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: { "content-type": "application/json" } });
}
function cell(v) {
  if (v instanceof ArrayBuffer) return "(blob, " + v.byteLength + " bytes)";
  if (typeof v === "string" && v.length > 2000) return v.slice(0, 2000) + "...";
  return v;
}
async function readOnlyQuery(ctx, request) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const maxRows = Math.min(Number(body.maxRows) || ${QUERY_MAX_ROWS}, ${QUERY_MAX_ROWS});
  const maxBytes = Math.min(Number(body.maxBytes) || ${QUERY_MAX_BYTES}, ${QUERY_MAX_BYTES});
  const rows = [];
  let columns = [], bytes = 0, truncated = false;
  const run = () => {
    const cur = ctx.storage.sql.exec(String(body.sql || ""));
    columns = cur.columnNames || [];
    for (const row of cur) {
      const out = {};
      for (const k of Object.keys(row)) out[k] = cell(row[k]);
      const size = JSON.stringify(out).length;
      if (rows.length >= maxRows || bytes + size > maxBytes) { truncated = true; break; }
      rows.push(out);
      bytes += size;
    }
  };
  try {
    if (typeof ctx.storage.transactionSync === "function") {
      ctx.storage.transactionSync(() => { run(); throw ROLLBACK; });
    } else run();
  } catch (e) {
    if (e !== ROLLBACK) return json({ error: String((e && e.message) || e).slice(0, 300) }, 400);
  }
  return json({ columns, rows, truncated });
}
${OBJECTS_JS.replace("__CLASS_LIST__", JSON.stringify(classes)).replace("__ALIAS_LIST__", () => JSON.stringify(aliases)).replace("__KV_NAMES__", () => JSON.stringify(kv)).replace("__D1_NAMES__", () => JSON.stringify(d1)).replace("__R2_BUCKETS__", () => JSON.stringify(r2)).replace("__QUEUE_PRODUCERS__", () => JSON.stringify(producers))}
${o.appClass ? "" : PLAIN_MAIN_JS.replace("__CTX_CACHE__", () => o.cache ? CTX_CACHE_JS : "const __ctxCache = () => {};")}
${classes.map((c) => `export const ${c} = __wrapObject(${own(c)}, ${JSON.stringify(c)});`).join("\n")}
`;
}
function runtimeModuleSource(files) {
  return `const FILES = ${JSON.stringify(files)};
const TYPES = { html: "text/html;charset=utf-8", htm: "text/html;charset=utf-8", css: "text/css;charset=utf-8", js: "application/javascript;charset=utf-8", mjs: "application/javascript;charset=utf-8", json: "application/json;charset=utf-8", webmanifest: "application/manifest+json;charset=utf-8", svg: "image/svg+xml", xml: "application/xml;charset=utf-8", txt: "text/plain;charset=utf-8", md: "text/markdown;charset=utf-8", csv: "text/csv;charset=utf-8" };
function typeOf(path) { const m = path.match(/\\.([a-z0-9]+)$/i); return TYPES[(m ? m[1] : "").toLowerCase()] || "text/plain;charset=utf-8"; }
function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function page(status, title, text, back) {
  return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:80px auto;padding:0 20px;text-align:center"><p style="font-size:18px">' + esc(text) + '</p>' + (back ? '<p><a href="' + esc(back) + '">Back</a></p>' : '') + '</body>', { status: status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
}

/** The file for a URL path: "/" is index.html, "/about" finds about.html or about/index.html. */
export function findFile(pathname) {
  let path;
  try { path = decodeURIComponent(pathname).replace(/^\\/+/, ""); } catch (e) { return null; }
  const candidates = !path || path.endsWith("/") ? [path + "index.html"] : [path, path + ".html", path + "/index.html"];
  for (const c of candidates) if (Object.prototype.hasOwnProperty.call(FILES, c)) return { path: c, content: FILES[c] };
  return null;
}

/** Serve the app's own files, like a static app: GET and HEAD only, 404.html for missing pages. */
export function serveFiles(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  let file = findFile(new URL(request.url).pathname), status = 200;
  if (!file) {
    status = 404;
    file = Object.prototype.hasOwnProperty.call(FILES, "404.html") ? { path: "404.html", content: FILES["404.html"] } : null;
    if (!file) return page(404, "Page not found", "This page doesn't exist.");
  }
  return new Response(request.method === "HEAD" ? null : file.content, { status: status, headers: { "content-type": typeOf(file.path), "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" } });
}

/** A sign-up form post: POST to /signup. */
export function isSignup(request) {
  const p = new URL(request.url).pathname;
  return request.method === "POST" && (p === "/signup" || p === "/signup/");
}

const HONEYPOTS = ["_gotcha", "_hp", "hp", "honeypot", "website_url"];
const PER_IP_PER_DAY = 5;
const LIST_API = "https://list.openpolsia.internal/subscribe";
const TURNSTILE_FIELD = "cf-turnstile-response";
const YES = ["yes", "on", "true", "1"];

async function ipHash(sql, ip, day) {
  sql.exec("CREATE TABLE IF NOT EXISTS signup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  let row = sql.exec("SELECT value FROM signup_meta WHERE key = 'salt'").toArray()[0];
  if (!row) {
    const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    sql.exec("INSERT INTO signup_meta (key, value) VALUES ('salt', ?) ON CONFLICT(key) DO NOTHING", salt);
    row = sql.exec("SELECT value FROM signup_meta WHERE key = 'salt'").toArray()[0];
  }
  const data = new TextEncoder().encode(row.value + "|" + day + "|" + ip);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Save a sign-up (form post or JSON with an email field) in the signups
 *  table: at most ${"$"}{PER_IP_PER_DAY} per visitor IP per day, honeypot fields
 *  respected, one row per email address. A ticked newsletter box
 *  (newsletter=yes, its wording in consent) asks OpenPolsia for the
 *  newsletter once the company's list is on: it emails a confirmation link
 *  (double opt-in), checking OpenPolsia's Turnstile token where its widget
 *  is. The sign-up itself is always saved. Answers with a thank-you page
 *  (or JSON for a JSON request). */
export async function handleSignup(request, sql) {
  const isJson = (request.headers.get("content-type") || "").includes("application/json");
  const ref = request.headers.get("referer") || "";
  let back = "/", page_ = null, tag = null;
  try {
    const r = new URL(ref);
    if (r.host === new URL(request.url).host) { back = r.pathname + r.search; page_ = r.pathname; tag = r.searchParams.get("ref"); }
  } catch (e) {}
  const answer = (ok, text, status, extra) => isJson ? new Response(JSON.stringify(ok ? Object.assign({ ok: true }, extra || {}) : { error: text }), { status: status || (ok ? 200 : 400), headers: { "content-type": "application/json" } }) : page(status || (ok ? 200 : 400), ok ? "Thanks" : "Sign-up", text, back);

  const fields = {};
  if (isJson) {
    let b = {};
    try { b = await request.json(); } catch (e) {}
    if (b && typeof b === "object") for (const k of Object.keys(b).slice(0, 30)) if (typeof b[k] === "string") fields[k] = b[k];
  } else {
    let form = null;
    try { form = await request.formData(); } catch (e) {}
    if (form) for (const [k, v] of form.entries()) if (typeof v === "string" && Object.keys(fields).length < 30) fields[k] = v;
  }
  const keys = Object.keys(fields);
  const pick = (test) => { const k = keys.find(test); return k ? String(fields[k]).trim() : ""; };
  if (keys.some((k) => HONEYPOTS.includes(k.toLowerCase()) && String(fields[k]).trim())) return answer(true, "Thanks! You're on the list.");
  const email = pick((k) => /email/i.test(k)).toLowerCase();
  if (email.length > 254 || !/^[^\\s@<>]+@[^\\s@<>]+\\.[^\\s@<>]{2,}$/.test(email)) return answer(false, "Please enter a valid email address.");
  const name = pick((k) => /name/i.test(k) && !/email/i.test(k)).slice(0, 100);
  const message = pick((k) => /message|msg|comment/i.test(k)).slice(0, 1000);
  const extra = {};
  for (const k of keys) {
    if (/email/i.test(k) || HONEYPOTS.includes(k.toLowerCase()) || k === TURNSTILE_FIELD || (name && /name/i.test(k)) || (message && /message|msg|comment/i.test(k))) continue;
    extra[k.slice(0, 50)] = String(fields[k]).slice(0, 500);
  }

  sql.exec("CREATE TABLE IF NOT EXISTS signup_limit (day TEXT NOT NULL, hash TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, hash))");
  const day = new Date().toISOString().slice(0, 10);
  const hash = await ipHash(sql, request.headers.get("cf-connecting-ip") || "", day);
  sql.exec("DELETE FROM signup_limit WHERE day < ?", day);
  sql.exec("INSERT INTO signup_limit (day, hash, n) VALUES (?, ?, 0) ON CONFLICT(day, hash) DO NOTHING", day, hash);
  const allowed = sql.exec("UPDATE signup_limit SET n = n + 1 WHERE day = ? AND hash = ? AND n < ? RETURNING n", day, hash, PER_IP_PER_DAY).toArray().length > 0;
  if (!allowed) return answer(false, "Too many sign-ups, please try again tomorrow.", 429);

  const refTag = tag && /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(tag) ? tag.toLowerCase() : null;
  // The newsletter box: OpenPolsia's part (newsletter.ts); never refuses the sign-up
  const wantsList = YES.includes(String(fields.newsletter || "").trim().toLowerCase());
  let listed = null;
  if (wantsList) {
    let r = null;
    try {
      const res = await fetch(LIST_API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: email, newsletter: true, form: String(fields.form || "").slice(0, 60), page: page_, ref: refTag, consent: String(fields.consent || "").slice(0, 300), host: new URL(request.url).host, token: String(fields[TURNSTILE_FIELD] || "").trim().slice(0, 4096) })
      });
      r = await res.json().catch(() => null);
    } catch (e) {}
    listed = r && typeof r.newsletter === "string" ? r.newsletter : "unavailable";
  }
  const THANKS = {
    pending: "Thanks! Check your inbox and confirm your subscription (the email may take a few minutes).",
    robot: "Thanks, you're signed up. For the newsletter, tick \\"I'm not a robot\\" and send the form again.",
    unavailable: "Thanks, you're signed up. The newsletter confirmation couldn't be sent right now: please try again later."
  };

  sql.exec(${JSON.stringify(SIGNUPS_TABLE_SQL)});
  const added = sql.exec(
    "INSERT INTO signups (email, name, message, fields, page, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING RETURNING id",
    email, name || null, message || null, JSON.stringify(extra), page_ ? page_.slice(0, 200) : null, refTag, new Date().toISOString()
  ).toArray().length > 0;
  const res = answer(true, THANKS[listed] || "Thanks! You're on the list.", 200, listed ? { newsletter: listed } : null);
  if (added) res.headers.set("${SIGNUP_HEADER}", "1");
  return res;
}
` + AUTH_HELPER_JS;
}
var AUTH_HELPER_JS = String.raw`
// ---------- Sign-in: handleAuth and getUser (openpolsia.json or firmkit.json "auth": true) ----------
const AUTH_PREFIX = "/auth";
const AUTH_SETTINGS = "openpolsia.json (or firmkit.json)";
const AUTH_COOKIE = "__Host-op_session";
const AUTH_STATE_COOKIE = "__Host-op_auth_state";
const AUTH_API = "https://auth.openpolsia.internal";
const SESSION_DAYS = 30;
const LINK_MINUTES = 15;
const AGENT_HEADER = "x-openpolsia-agent";
// The requests whose agent proof handleAuth accepted: getUser's user for them
const agentUsers = new WeakMap();
// getUser's answer per request object (the team asked once per request)
const requestUsers = new WeakMap();
const authEnc = new TextEncoder();
function b64u(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64u(s) { const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); }
async function sha256b64u(text) { return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", authEnc.encode(text)))); }
let authKey = null, authKeyOf = null;
async function authHmac(env) {
  if (!env || !env.AUTH_SECRET) throw new Error('Sign-in needs "auth": true in ' + AUTH_SETTINGS + '; deploy again after adding it.');
  if (authKeyOf !== env.AUTH_SECRET) { authKey = await crypto.subtle.importKey("raw", authEnc.encode(env.AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]); authKeyOf = env.AUTH_SECRET; }
  return authKey;
}
async function seal(env, purpose, data) {
  const body = b64u(authEnc.encode(JSON.stringify(data)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await authHmac(env), authEnc.encode(purpose + "|" + body)));
  return body + "." + b64u(sig);
}
async function unseal(env, purpose, value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  const i = value.indexOf(".");
  if (i < 1) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await authHmac(env), unb64u(value.slice(i + 1)), authEnc.encode(purpose + "|" + value.slice(0, i))))) return null;
    const data = JSON.parse(new TextDecoder().decode(unb64u(value.slice(0, i))));
    return data && typeof data.exp === "number" && data.exp > Date.now() ? data : null;
  } catch (e) { return null; }
}
function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) { const i = part.indexOf("="); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); }
  return null;
}
function cookieLine(name, value, maxAge) { return name + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + maxAge; }
/** A path on this site only ("/" otherwise): no other host, no scheme. */
function localPath(p) {
  p = String(p || "");
  return p.startsWith("/") && !p.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(p) && p.length <= 1000 ? p : "/";
}
/** A request from this app's own pages (apps on the apps domains are same-site to each other). */
function fromThisSite(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin === new URL(request.url).origin;
}
function validEmail(e) { return typeof e === "string" && e.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(e); }
function go(to, status, cookies) {
  const h = new Headers({ location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const c of cookies || []) h.append("set-cookie", c);
  return new Response(null, { status: status, headers: h });
}
/** The app's brand (handleAuth's opts.brand: { ink, paper, primary, font, logo, fontUrl }, the
 *  company's "Brand" document in config.js): only values that can't leave their place in the page. */
function authBrand(b) {
  b = b && typeof b === "object" ? b : {};
  const hex = (v, d) => (typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : d);
  const url = (v) => (typeof v === "string" && v.length <= 2000 && /^(https:\/\/|\/(?!\/))[^\s"'<>()\\]*$/.test(v) ? v : "");
  return {
    ink: hex(b.ink, "#1b1b1f"), paper: hex(b.paper, "#f7f7f5"), primary: hex(b.primary, "#1b1b1f"),
    font: typeof b.font === "string" && /^[\w\s,'"-]{1,200}$/.test(b.font) ? b.font : "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
    logo: url(b.logo), fontUrl: typeof b.fontUrl === "string" && b.fontUrl.startsWith("https://") ? url(b.fontUrl) : ""
  };
}
function authPage(status, title, inner, brand) {
  const b = authBrand(brand);
  const line = "color-mix(in srgb," + b.ink + " 16%,transparent)";
  const css = "body{margin:0;min-height:100vh;display:grid;place-items:center;background:" + b.paper + ";color:" + b.ink + ";font:16px/1.5 " + b.font + ";-webkit-font-smoothing:antialiased}" +
    "main{box-sizing:border-box;width:min(400px,100% - 32px);margin:24px 0;padding:32px 28px;text-align:center;background:color-mix(in srgb," + b.paper + ",#fff 60%);border:1px solid " + line + ";border-radius:16px}" +
    ".logo{display:block;max-height:36px;max-width:220px;margin:0 auto 16px}h1{font-size:22px;line-height:1.25;margin:0 0 20px}a{color:" + b.primary + "}p{margin:8px 0}.or{opacity:.6}" +
    "input,button,.btn{box-sizing:border-box;display:block;width:100%;font:inherit;padding:11px 14px;border-radius:10px}input{border:1px solid " + line + ";background:#fff;color:#1b1b1f}" +
    "button{border:1px solid " + b.primary + ";background:" + b.primary + ";color:" + b.paper + ";font-weight:600;cursor:pointer}.btn{border:1px solid " + line + ";color:inherit;text-decoration:none;font-weight:600}";
  return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + esc(title) + '</title>' +
    (b.fontUrl ? '<link rel="stylesheet" href="' + esc(b.fontUrl) + '">' : "") + '<style>' + css + '</style><body><main>' + (b.logo ? '<img class="logo" src="' + esc(b.logo) + '" alt="">' : "") + inner + '</main></body>',
    { status: status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}
function authMessage(status, text, link, label, brand) {
  return authPage(status, "Sign in", '<p>' + esc(text) + '</p>' + (link ? '<p><a href="' + esc(link) + '">' + esc(label || "Back") + '</a></p>' : ""), brand);
}
async function authApi(path, body) {
  try {
    const res = await fetch(AUTH_API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json();
    return Object.assign({ status: res.status }, j && typeof j === "object" ? j : {});
  } catch (e) { return { status: 503, error: "unavailable" }; }
}
/** This email's role in the app's company on the platform: "owner", "admin",
 *  "member" or null. Asked live (a removal counts at once); null when the
 *  platform can't be reached. */
async function askTeam(email) {
  const a = await authApi("/team", { email: email });
  return a.team === "owner" || a.team === "admin" || a.team === "member" ? a.team : null;
}
/** The same for the app's own code (a cron that emails the team, say): an
 *  address's role now. Needs "auth". It says nothing about who is asking:
 *  that is getUser. */
export async function teamOf(env, email) {
  if (!env || !env.AUTH_SECRET) return null;
  const e = String(email || "").trim().toLowerCase();
  return validEmail(e) ? askTeam(e) : null;
}
/** Work after the answer: the request's ctx.waitUntil (the wrapper's), else
 *  left running (a Durable Object stays). A failure is logged. */
function authLater(request, p) {
  const q = Promise.resolve(p).catch((e) => console.error("auth:", String(e && e.message || e)));
  try { const m = globalThis[Symbol.for("openpolsia.ctx")]; const c = m && m.get(request); if (c && typeof c.waitUntil === "function") c.waitUntil(q); } catch (e) {}
}
/** opts.allowed(email, { team }) said yes (team: asked here unless given). */
async function mayUse(opts, email, team) {
  if (!opts || typeof opts.allowed !== "function") return true;
  try { return (await opts.allowed(email, { team: team === undefined ? await askTeam(email) : team })) === true; } catch (e) { console.error("auth: allowed() failed", String(e && e.message || e)); return false; }
}

/** The signed-in user ({ id, email, name, picture, via: "google" | "microsoft" | "email" | "agent",
 *  team: "owner" | "admin" | "member" | null }), or null. team: the person's role in the app's
 *  company, asked once per request. A request that changes something counts only from this site's own pages. */
export async function getUser(request, env) {
  if (!env || !env.AUTH_SECRET) return null;
  // Claude for a founder: only as handleAuth checked it, never a cookie with it
  if (request.headers.has(AGENT_HEADER)) return agentUsers.get(request) || null;
  if (!requestUsers.has(request)) requestUsers.set(request, sessionUser(request, env).then(async (s) => (s ? Object.assign({}, s.user, { team: s.src === "platform" ? await askTeam(s.user.email) : null }) : null)));
  return requestUsers.get(request);
}
/** The session's sealed { user, src }: src "platform" only for the verified flows below. */
async function sessionUser(request, env) {
  // A WebSocket is a GET another site's page can open with the cookie: only from this app's own origin
  if ((request.headers.get("upgrade") || "").toLowerCase() === "websocket") {
    if (request.headers.get("origin") !== new URL(request.url).origin) return null;
  } else if (request.method !== "GET" && request.method !== "HEAD" && !fromThisSite(request)) return null;
  const s = await unseal(env, "session", readCookie(request, AUTH_COOKIE));
  return s && s.user && typeof s.user.email === "string" ? s : null;
}

/** Sign this user in (a session cookie for 30 days), then on to next. A session
 *  the app makes itself never has a team (getUser's team is null): the app's own
 *  way of signing in proves nothing to the platform. */
export async function signIn(request, env, user, next) {
  return startSession(request, env, user, next, false);
}
/** The session cookie; platform: true only from handleAuth's verified flows (Google, Microsoft, a link it emailed). */
async function startSession(request, env, user, next, platform) {
  const exp = Date.now() + SESSION_DAYS * 86400000;
  const value = await seal(env, "session", { user: { id: String(user.id), email: String(user.email).toLowerCase(), name: user.name || null, picture: user.picture || null, via: user.via || null }, exp: exp, src: platform ? "platform" : "app" });
  return go(localPath(next), 303, [cookieLine(AUTH_COOKIE, value, SESSION_DAYS * 86400), cookieLine(AUTH_STATE_COOKIE, "", 0)]);
}

/** A link that signs this email address in, once, within 15 minutes: for an
 *  email. Its session has no team: only links sendSignInLink emailed (the
 *  mailbox proven) do. */
export async function signInLink(request, env, email, next) {
  return linkFor(request, env, email, next, false);
}
async function linkFor(request, env, email, next, mailed) {
  const e = String(email || "").trim().toLowerCase();
  if (!validEmail(e)) throw new Error("Not an email address.");
  const t = await seal(env, "link", { email: e, next: localPath(next), jti: b64u(crypto.getRandomValues(new Uint8Array(16))), exp: Date.now() + LINK_MINUTES * 60000, m: mailed ? 1 : 0 });
  return new URL(request.url).origin + AUTH_PREFIX + "/email?t=" + encodeURIComponent(t);
}

/** Email that link from the company address (needs "auth": true). Answers { ok: true } or { error }. */
export async function sendSignInLink(request, env, email, next, opts) {
  if (!env.RESEND_KEY) return { error: 'Sending sign-in links needs "auth": true in ' + AUTH_SETTINGS + ' (and no RESEND_KEY of your own in "secrets").' };
  let link;
  try { link = await linkFor(request, env, email, next, true); } catch (e) { return { error: "Please enter a valid email address." }; }
  const name = (opts && opts.name) || new URL(request.url).host;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: "Bearer " + env.RESEND_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      ...(opts && opts.from ? { from: opts.from } : {}),
      to: String(email).trim().toLowerCase(),
      subject: "Your sign-in link for " + name,
      html: "<p>Click to sign in to " + esc(name) + ":</p><p><a href=\"" + esc(link) + "\">Sign in</a></p><p>The link works once, for " + LINK_MINUTES + " minutes. If you didn't ask for it, you can ignore this email.</p>",
      text: "Sign in to " + name + ": " + link + "\n\nThe link works once, for " + LINK_MINUTES + " minutes. If you didn't ask for it, you can ignore this email."
    })
  });
  return res.ok ? { ok: true } : { error: "The email couldn't be sent. Please try again later." };
}

/** Answers the sign-in routes under /auth: /auth/login, /auth/google,
 *  /auth/microsoft, /auth/callback, /auth/email, /auth/logout. Null for every other path.
 *  opts: { name, from, allowed: async (email, { team }) => true/false (team: the
 *  person's role in the company, or null), brand: { ink, paper, primary, font,
 *  logo, fontUrl } (the app's look; checked values only) }. */
export async function handleAuth(request, env, opts) {
  const url = new URL(request.url);
  if (request.headers.has(AGENT_HEADER)) {
    // Claude for a founder (the platform's callApp): its proof for this request, then allowed()
    const a = await unseal(env, "agent", request.headers.get(AGENT_HEADER));
    const no = (status, error) => Response.json({ error: error }, { status: status, headers: { "cache-control": "no-store" } });
    const bodyHash = async () => b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", await request.clone().arrayBuffer())));
    if (!a || a.m !== request.method || a.p !== url.pathname + url.search || !validEmail(a.email) || typeof a.b !== "string" || a.b !== (await bodyHash())) return no(401, "The agent's sign-in expired or isn't for this request.");
    if (url.pathname.startsWith(AUTH_PREFIX + "/")) return no(400, "Already signed in as " + a.email + ".");
    const team = await askTeam(a.email);
    if (!(await mayUse(opts, a.email, team))) return no(403, a.email + " has no access here.");
    agentUsers.set(request, { id: String(a.id), email: a.email, name: a.name || null, picture: null, via: "agent", team: team });
    return null;
  }
  if (!url.pathname.startsWith(AUTH_PREFIX + "/")) return null;
  const route = url.pathname.slice(AUTH_PREFIX.length);
  const name = (opts && opts.name) || url.host;
  const next = localPath(url.searchParams.get("next") || "/");
  const again = AUTH_PREFIX + "/login?next=" + encodeURIComponent(next);
  const get = request.method === "GET" || request.method === "HEAD";
  const brand = opts && opts.brand;
  const page = (status, title, inner) => authPage(status, title, inner, brand);
  const msg = (status, text, link, label) => authMessage(status, text, link, label, brand);
  if (route === "/login" && get) {
    const button = (p, label) => '<p><a href="' + esc(AUTH_PREFIX + "/" + p + "?next=" + encodeURIComponent(next)) + '" class="btn">' + label + '</a></p>';
    const social = env.AUTH_URL ? button("google", "Sign in with Google") + button("microsoft", "Sign in with Microsoft") : "";
    const email = env.RESEND_KEY ? '<form method="post" action="' + AUTH_PREFIX + '/email"><input type="hidden" name="next" value="' + esc(next) + '"><p><input type="email" name="email" required autocomplete="email" placeholder="you@example.com"></p><p><button type="submit">Email me a sign-in link</button></p></form>' : "";
    return page(200, "Sign in to " + name, "<h1>Sign in to " + esc(name) + "</h1>" + social + (social && email ? '<p class="or">or</p>' : "") + email);
  }
  if ((route === "/google" || route === "/microsoft") && get) {
    if (!env.AUTH_URL) return msg(500, 'Sign-in needs "auth": true in ' + AUTH_SETTINGS + '; deploy again after adding it.');
    // The broker's start for this provider: AUTH_URL is Google's, Microsoft's sits next to it
    const start = route === "/google" ? env.AUTH_URL : env.AUTH_URL.replace(/\/google$/, "/microsoft");
    const s = b64u(crypto.getRandomValues(new Uint8Array(24)));
    const sealed = await seal(env, "state", { s: s, exp: Date.now() + 600000 });
    const back = url.origin + AUTH_PREFIX + "/callback" + (next !== "/" ? "?next=" + encodeURIComponent(next) : "");
    return go(start + "?to=" + encodeURIComponent(back) + "&state=" + (await sha256b64u(s)), 302, [cookieLine(AUTH_STATE_COOKIE, sealed, 600)]);
  }
  if (route === "/callback" && get) {
    const failed = url.searchParams.get("op_auth_error");
    if (failed === "unverified") return msg(403, "Microsoft didn't confirm an email address for that account. Use Google or an email link.", again, "Sign in another way");
    if (failed) return msg(failed === "access_denied" ? 200 : 503, failed === "access_denied" ? "Sign-in was cancelled." : "Sign-in didn't work this time. Please try again.", failed === "access_denied" ? next : again, failed === "access_denied" ? "Back" : "Try again");
    // This browser started it: the sealed cookie, before the token is spent
    const st = await unseal(env, "state", readCookie(request, AUTH_STATE_COOKIE));
    if (!st || typeof st.s !== "string") return msg(400, "Please start the sign-in again in this browser.", again, "Sign in again");
    const hash = await sha256b64u(st.s);
    const token = url.searchParams.get("op_auth") || "";
    let claimed = null;
    try { claimed = JSON.parse(new TextDecoder().decode(unb64u(token.split(".")[0]))); } catch (e) {}
    if (!claimed || claimed.st !== hash) return msg(400, "Please start the sign-in again in this browser.", again, "Sign in again");
    const answer = await authApi("/verify", { token: token });
    if (!answer.user) return msg(400, "This sign-in expired or was already used.", again, "Sign in again");
    if (answer.state !== hash) return msg(400, "Please start the sign-in again in this browser.", again, "Sign in again");
    const via = answer.provider === "microsoft" ? "microsoft" : "google";
    if (answer.user.emailVerified !== true) return msg(403, (via === "microsoft" ? "Microsoft" : "Google") + " hasn't verified this account's email address, so it can't sign in here.", next);
    if (!(await mayUse(opts, String(answer.user.email).toLowerCase()))) return msg(403, answer.user.email + " has no access here.", again, "Use another account");
    return startSession(request, env, { id: answer.user.id, email: answer.user.email, name: answer.user.name, picture: answer.user.picture, via: via }, next, true);
  }
  if (route === "/email" && get) {
    const t = url.searchParams.get("t") || "";
    const link = await unseal(env, "link", t);
    if (!link) return msg(400, "This sign-in link expired or isn't valid. Please ask for a new one.", again, "Sign in");
    return page(200, "Sign in", '<p>Sign in to ' + esc(name) + ' as <strong>' + esc(link.email) + '</strong>?</p><form method="post" action="' + AUTH_PREFIX + '/email"><input type="hidden" name="t" value="' + esc(t) + '"><button type="submit">Sign in</button></form>');
  }
  if (route === "/email" && request.method === "POST") {
    const isJson = (request.headers.get("content-type") || "").includes("application/json");
    const reply = (status, text, ok) => isJson ? Response.json(ok ? { ok: true, message: text } : { error: text }, { status: status }) : msg(status, text, ok ? null : again, ok ? null : "Back");
    // Only this site's own forms: no other site signs a visitor in, or sends links in its name
    if (!fromThisSite(request)) return reply(403, "Please use the sign-in form on this site.", false);
    let fields = {};
    try {
      if (isJson) { const b = await request.json(); if (b && typeof b === "object") fields = b; }
      else { const f = await request.formData(); for (const [k, v] of f.entries()) if (typeof v === "string") fields[k] = v; }
    } catch (e) {}
    if (typeof fields.t === "string" && fields.t) {
      const link = await unseal(env, "link", fields.t);
      if (!link || typeof link.jti !== "string") return reply(400, "This sign-in link expired or isn't valid. Please ask for a new one.", false);
      const taken = await authApi("/consume", { jti: link.jti, exp: link.exp, email: link.email });
      if (!taken.ok) return reply(400, taken.status === 503 ? "Sign-in is unavailable right now. Please try again in a minute." : "This sign-in link was already used. Please ask for a new one.", false);
      // Only a link sent to that mailbox (sendSignInLink) proves the address: else no team
      const mailed = link.m === 1;
      if (!(await mayUse(opts, link.email, mailed ? undefined : null))) return reply(403, link.email + " has no access here.", false);
      // The id: the platform's per-company one (it stays when everyone is signed out)
      return startSession(request, env, { id: String(taken.id), email: link.email, name: null, picture: null, via: "email" }, link.next, mailed);
    }
    const email = String(fields.email || "").trim().toLowerCase();
    if (!validEmail(email)) return reply(400, "Please enter a valid email address.", false);
    if (!env.RESEND_KEY) return reply(400, 'Sending sign-in links needs "auth": true in ' + AUTH_SETTINGS + ' (and no RESEND_KEY of your own in "secrets").', false);
    const done = "If " + email + " can sign in here, a sign-in link is on its way. It works once, for " + LINK_MINUTES + " minutes.";
    if (typeof fields.website_url === "string" && fields.website_url.trim()) return reply(200, done, true);
    const room = await authApi("/link", { ip: request.headers.get("cf-connecting-ip") || "" });
    if (!room.ok) return reply(room.status === 429 ? 429 : 503, room.status === 429 ? "Too many sign-in links asked for. Please try again tomorrow." : "Sign-in is unavailable right now. Please try again in a minute.", false);
    // Sent after the answer: an address with access answers like one without
    if (await mayUse(opts, email)) authLater(request, sendSignInLink(request, env, email, fields.next || next, opts).then((out) => { if (out.error) console.error("auth: the sign-in link wasn't sent:", out.error); }));
    return reply(200, done, true);
  }
  if (route === "/logout" && get) return page(200, "Sign out", '<form method="post" action="' + AUTH_PREFIX + "/logout?next=" + esc(encodeURIComponent(next)) + '"><button type="submit">Sign out</button></form>');
  if (route === "/logout" && request.method === "POST") {
    if (!fromThisSite(request)) return msg(403, "Please use the Sign out button on this site.", "/");
    return go(next, 303, [cookieLine(AUTH_COOKIE, "", 0)]);
  }
  return null;
}

/** A request Twilio made for this app ("phone" in openpolsia.json): the
 *  platform checked Twilio's signature and signed it with env.PHONE_SECRET.
 *  Answers Twilio's parameters (From, To, CallSid, Digits, ...) as an
 *  object, or null when the request isn't from the platform (answer 403). */
export async function phoneRequest(request, env) {
  if (!env || !env.PHONE_SECRET) return null;
  const header = request.headers.get("x-phone-signature") || "";
  const parts = {};
  for (const p of header.split(",")) { const i = p.indexOf("="); if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(Date.now() / 1000 - t) > 300) return null;
  const url = new URL(request.url);
  const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.clone().text();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.PHONE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + request.method.toUpperCase() + " " + url.pathname + url.search + "." + body)));
  const want = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  if (want.length !== parts.v1.length) return null;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  if (d !== 0) return null;
  const params = Object.fromEntries(url.searchParams);
  if (body && (request.headers.get("content-type") || "").includes("application/x-www-form-urlencoded")) Object.assign(params, Object.fromEntries(new URLSearchParams(body)));
  else if (body) { try { Object.assign(params, JSON.parse(body)); } catch (e) {} }
  return params;
}
`;
export {
  RUNTIME_VERSION,
  cachesModuleSource,
  runtimeModuleSource,
  wrapperSource
};
