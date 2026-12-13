// The undo of an app script, by row: what a production run of runAppScript
// records inside the app's database, and how restoreAppDb puts it back.
//
// The rule is all or nothing.
//   1. The undo runs only when everything the script touched is still exactly
//      as the script left it. Else it changes nothing and says what differs.
//   2. Every row it added or changed is still there, every value the same.
//   3. Every key and unique value of a row it deleted or changed is free.
//   4. Its tables, with their indexes, triggers and views, are the same.
//   5. No row saved since belongs (declared foreign key) to a row that goes,
//      or to a key that gets another row; no row put back lost its parent.
//   6. Then each of its rows is as before the script, and what it added is
//      gone. Everything else stays as it is now.
//
// Not seen (UNDO_NOT_SEEN in app-scripts.ts, on the founder's card):
//   - someone changed something, and it ended exactly as the script left it;
//   - something wasn't saved because of the script: its row or unique index
//     was in the way, or the row to change was gone;
//   - a number or key given out again: a row put back belongs to whoever has
//     the number of its parent now. (Seen when that one's number is higher than
//     any at the end of the script.)
//   - rows that belong together without a declared foreign key.
//
// Recording must not change what a script does, so each db.exec reaches SQLite
// as it is, and only what is plainly simple is recorded (__undoLook): one
// SELECT, INSERT, UPDATE or DELETE, or a table, index, view or column added.
// Before anything else, when in doubt, and when a statement fails, the tables
// are copied as they were before the script (__backup in app-runtime.ts), and
// the rest runs without any of this. No room for that copy: NO_BACKUP, and the
// whole script is undone.
//
// Recorded: three triggers per table log each row the script is about to
// change, as it was. Cascades, upserts and the app's own triggers go through
// them too. At the end the log keeps each row twice, before and after, and
// only if it changed. A statement over the limits fails before it did anything.
//
// All of this runs in the app's sandbox, next to SCRIPT_OPS_JS: a change here
// needs a new runtime. Its restore point is one row in the list of them. It
// names the log, and a table that never exists: so r34, which would take it
// for a full copy, refuses it.

/** The first runtime whose scripts record by row (an older one can't undo
 *  such a run) */
export const ROW_UNDO_RUNTIME = 35;

/** The part of the wrapper's source. `list`: the table of restore points;
 *  `prefix`: of the names of their tables. Comments in it are written as
 *  ${/* ... *\/ ""}: they stay out of the deployed Worker, whose first part
 *  has a limit (check:app-part).
 *
 *  In its SQL, T is a row of one of the app's tables, P of a parent table, and
 *  S a row of the log (Old and New: of before and of after the script).
 *  A row of the log has:
 *    tbl    the table's number; id: its rowid, or its key (WITHOUT ROWID)
 *    side   "before" the script, "none" (no row had that id), "after" it, or
 *           "child": a row it left alone, that belongs to a row it changed
 *    note   "moved": the row with this id was deleted or got another; "other":
 *           this id belongs to another row than before the script
 *    found  where the row is now (its rowid; 1 in a WITHOUT ROWID table)
 *    c0...  its values */
export const rowUndoSource = (list: string, prefix: string) => String.raw`const __UNDO_COLS = 94;
const __UNDO_TRIGGER = "_openpolsia_undo_";
const __QUOTED = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]/g;
${/** SQL without its comments, and with q for each string and quoted name */ ""}
function __bare(q) {
  return String(q || "").replace(__QUOTED, (m) => (m[0] === "-" || m[0] === "/" ? " " : " q "));
}
${/** Why SQL (a statement, or of the schema) could do something else while it is
 *  recorded, or "". REPLACE deletes rows without firing triggers; ROLLBACK
 *  ends our transaction; a FAIL keeps half a statement; SQLite counts broken
 *  DEFERRED keys in another way next to a trigger; the others would see our
 *  triggers and tables. */ ""}
function __undoOdd(q) {
  const s = __bare(q);
  if (/\breplace\b(?!\s*\()/i.test(s)) return "it uses REPLACE (INSERT ... ON CONFLICT DO UPDATE can be recorded)";
  const rule = s.match(/\b(?:rollback|fail|deferred)\b/i);
  if (rule) return "it uses " + rule[0].toUpperCase();
  const own = String(q).match(/total_changes|sqlite_(?:temp_)?(?:master|schema)|table_list|_openpolsia_/i);
  return own ? "it uses " + own[0].toLowerCase() : "";
}
${/** a AND b AND ..., nested as flat as it goes (SQLite's depth limit is 100) */ ""}
function __joined(list, op, empty) {
  if (list.length < 2) return list[0] || empty;
  const m = list.length >> 1;
  return "(" + __joined(list.slice(0, m), op) + op + __joined(list.slice(m), op) + ")";
}
${/** The same value: type and bytes, whatever the column's collation */ ""}
function __same(a, b) { return "(typeof(" + a + ") = typeof(" + b + ") AND +" + a + " IS +" + b + " COLLATE BINARY)"; }
function __all(conditions) { return __joined(conditions, " AND ", "1"); }
function __slots(n, alias) { return Array.from({ length: n }, (_, i) => (alias ? alias + "." : "") + "c" + i); }
${/** Where the log has a column of a table */ ""}
function __slot(table, column) { return "c" + table.cols.indexOf(column); }
function __columnsOf(sql, name) { return sql.exec("PRAGMA table_xinfo(" + __q(name) + ")").toArray(); }
${/** What tells a table's rows apart: rowid, the name it can be read by (null:
 *  WITHOUT ROWID, so by pk). alias: the column that is the rowid. cols: the
 *  stored ones. null: columns took all three names of the rowid. */ ""}
function __keyOf(sql, name) {
  const info = __columnsOf(sql, name);
  const names = info.map((c) => String(c.name).toLowerCase());
  const cols = info.filter((c) => !(Number(c.hidden) >= 1)).map((c) => String(c.name));
  const pk = info.filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk);
  const table = sql.exec("SELECT wr FROM pragma_table_list(?) WHERE schema = 'main'", name).toArray()[0];
  if (table && Number(table.wr)) return { rowid: null, pk: pk.map((c) => String(c.name)), alias: null, cols };
  const rowid = ["rowid", "_rowid_", "oid"].find((r) => !names.includes(r));
  ${/* INTEGER PRIMARY KEY is the rowid (with DESC it isn't, and has an index) */ ""}
  const alias = pk.length === 1 && /^integer$/i.test(pk[0].type) && !sql.exec("PRAGMA index_list(" + __q(name) + ")").toArray().some((i) => i.origin === "pk") ? String(pk[0].name) : null;
  return rowid ? { rowid, pk: [], alias, cols } : null;
}
${/** The key a person knows a table's rows by: its primary key, or else a
 *  UNIQUE of NOT NULL columns, with the collations of the index (so a lookup
 *  uses it). null: the rowid is all there is. */ ""}
function __declaredKey(sql, name) {
  const info = __columnsOf(sql, name);
  const unique = sql.exec("PRAGMA index_list(" + __q(name) + ")").toArray().filter((i) => Number(i.unique) && !Number(i.partial)).map((i) => {
    const parts = sql.exec("PRAGMA index_xinfo(" + __q(i.name) + ")").toArray().filter((p) => Number(p.key));
    return { primary: i.origin === "pk", cols: parts.map((p) => info.find((c) => Number(c.cid) === Number(p.cid))), collate: parts.map((p) => " COLLATE " + __q(p.coll)) };
  });
  const index = unique.find((i) => i.primary) || (!info.some((c) => Number(c.pk)) && unique.find((i) => i.cols.every((c) => c && !Number(c.hidden) && Number(c.notnull))));
  if (index) return { cols: index.cols.map((c) => String(c.name)), collate: index.collate };
  const alias = info.find((c) => Number(c.pk));
  return alias ? { cols: [String(alias.name)], collate: [""] } : null;
}
${/** The id of the row an alias stands for: one exact value */ ""}
function __idSql(table, alias) {
  if (table.rowid) return alias + "." + table.rowid;
  return table.pk.map((c) => { const v = alias + "." + __q(c); return "CASE typeof(" + v + ") WHEN 'text' THEN 't' || hex(" + v + ") WHEN 'blob' THEN 'b' || hex(" + v + ") ELSE quote(" + v + ") END"; }).join(" || ',' || ");
}
${/** T has the primary key that S holds (WITHOUT ROWID: by its index) */ ""}
function __byKey(table, cols, collate) { return __all(cols.map((c, i) => "T." + __q(c) + " = S." + __slot(table, c) + ((collate && collate[i]) || ""))); }
function __equal(table) { return __all(table.cols.map((c) => __same("T." + __q(c), "S." + __slot(table, c)))); }
${/** T is a row the log found */ ""}
function __inLog(table, log, sides) {
  const of = (what) => "(SELECT " + what + " FROM " + __q(log) + " WHERE tbl = " + table.n + " AND side IN (" + sides + ") AND found IS NOT NULL)";
  return table.rowid ? "T." + table.rowid + " IN " + of("found") : "(" + table.pk.map((c) => "T." + __q(c)).join(", ") + ") IN " + of(table.pk.map((c) => __slot(table, c)).join(", "));
}
${/** The declared foreign keys of the database: child and parent table, and
 *  their columns */ ""}
function __links(sql) {
  const links = new Map(), tables = new Map(__userObjects(sql).filter((o) => o.type === "table").map((o) => [o.name.toLowerCase(), o.name]));
  for (const f of sql.exec('SELECT m.name AS child, f.id, f.seq, f."table" AS parent, f."from" AS source, f."to" AS target FROM sqlite_master AS m JOIN pragma_foreign_key_list(m.name) AS f WHERE m.type = \'table\' AND substr(m.name, 1, 4) != \'_cf_\' ORDER BY m.name, f.id, f.seq').toArray()) {
    const parent = tables.get(String(f.parent).toLowerCase()), id = f.child + "|" + f.id;
    if (!parent) continue;
    const link = links.get(id) || { id: Number(f.id), child: f.child, parent, from: [], to: [], bare: [] };
    const columns = __columnsOf(sql, parent), pk = columns.find((c) => Number(c.pk) === Number(f.seq) + 1);
    const target = f.target === null ? pk : columns.find((c) => String(c.name).toLowerCase() === String(f.target).toLowerCase());
    link.from.push(String(f.source));
    link.to.push(target ? String(target.name) : "");
    ${/* SQLite compares them as the parent's type. So without the child's own
       (+), unless it is the same: then an index of the child can be used */ ""}
    const source = __columnsOf(sql, f.child).find((c) => String(c.name).toLowerCase() === String(f.source).toLowerCase());
    link.bare.push(target && source && String(source.type).toLowerCase() === String(target.type).toLowerCase() ? "" : "+");
    links.set(id, link);
  }
  return [...links.values()].filter((l) => l.to.every(Boolean));
}
function __sequences(sql) {
  try { return __exists(sql, "sqlite_sequence") ? sql.exec("SELECT name, seq FROM sqlite_sequence").toArray() : []; } catch (e) { return []; }
}

// ---------- Recording ----------

${/** Before the script: watch its changes, or copy the tables now when that
 *  can't work here. The state goes to __undoExec and __undoDone. */ ""}
function __undoStart(sql, b) {
  __pruneBackups(sql, b);
  const objects = __userObjects(sql);
  const undo = { b, mode: "full", objects, sequences: __sequences(sql), log: "${prefix}" + b.id + "_log", extra: 0, failed: null, full: null, points: [], tables: [], virtual: [], triggers: 0, size: 0 };
  undo.counts = objects.some((o) => o.type === "trigger" && /changes/i.test(o.sql));
  undo.virtual = objects.filter((o) => o.type === "table" && __VTABLE.test(o.sql)).map((o) => o.name.toLowerCase());
  try { undo.size = undo.checked = sql.databaseSize; } catch (e) {}
  const why = b.rows ? __undoCantWatch(sql, undo) : b.why;
  if (why || !b.rows) {
    undo.full = __backup(sql, b, { objs: objects, seq: undo.sequences, size: undo.size, why });
    undo.points = __backupState(sql);
    return undo;
  }
  undo.points = __backupState(sql);
  const shadows = __shadows(sql);
  for (const o of objects) {
    if (o.type !== "table" || __VTABLE.test(o.sql) || shadows.has(o.name)) continue;
    const key = __keyOf(sql, o.name);
    ${/* (For a full copy made halfway: the columns before the script) */ ""}
    o.cols = key ? key.cols : __columns(sql, o.name);
    o.rid = key && key.rowid;
    undo.tables.push(Object.assign({ n: undo.tables.length, name: o.name, sql: o.sql, all: __columnsOf(sql, o.name).map((c) => String(c.name)) }, key || { cols: o.cols }));
  }
  undo.width = Math.max(1, ...undo.tables.filter((t) => t.cols.length <= __UNDO_COLS).map((t) => t.cols.length));
  sql.exec("CREATE TABLE " + __q(undo.log) + " (n INTEGER PRIMARY KEY, tbl, id, side, note, found, " + __slots(undo.width).join(", ") + ")");
  ${/* Row 0: where the log was before the script's UPDATE that runs now */ ""}
  sql.exec("INSERT INTO " + __q(undo.log) + " (n, tbl, note) VALUES (0, -1, 0)");
  for (const t of undo.tables) __undoWatch(sql, undo, t);
  undo.mode = "rows";
  return undo;
}
${/** Why the changes of a script can't be watched in this database, or "" */ ""}
function __undoCantWatch(sql, undo) {
  const triggers = undo.objects.filter((o) => o.type === "trigger");
  ${/* Written by SQLite itself, so no trigger sees it */ ""}
  if (undo.virtual.some((v) => /["'\x60\]]/.test(v) || triggers.some((t) => t.sql.toLowerCase().includes(v)))) return "its triggers write to a virtual table (full-text search)";
  ${/* An AFTER trigger that drops the row's other triggers could hide an insert */ ""}
  if (triggers.some((t) => /^\s*create\s+trigger\s+(?:if\s+not\s+exists\s+)?\S+\s+after\b[\s\S]*\braise\s*\(\s*ignore\b/i.test(__bare(t.sql)))) return "one of its triggers uses RAISE(IGNORE)";
  if (triggers.length && Number(sql.exec("PRAGMA recursive_triggers").toArray()[0].recursive_triggers)) return "its triggers are recursive";
  const odd = undo.objects.find((o) => __undoOdd(o.sql));
  if (odd) return "in its " + odd.type + " " + __plain(odd.name) + " " + __undoOdd(odd.sql);
  return undo.b.dbLimit && undo.size + 2 * undo.b.rows.maxBytes > undo.b.dbLimit ? "the database is almost full" : "";
}
${/** The columns whose values are unique (all, when an index says it in a way of
 *  its own), without a key SQLite keeps the rows in order of */ ""}
function __uniqueColumns(sql, t) {
  const out = new Set();
  for (const i of sql.exec("PRAGMA index_list(" + __q(t.name) + ")").toArray()) {
    if (!Number(i.unique) || (t.pk.length && i.origin === "pk")) continue;
    const cols = sql.exec("PRAGMA index_xinfo(" + __q(i.name) + ")").toArray().filter((c) => Number(c.key)).map((c) => String(c.name));
    for (const c of Number(i.partial) || cols.some((c) => !t.cols.includes(c)) ? t.cols : cols) out.add(c);
  }
  return [...out];
}
${/** The triggers that log what the script does to one table */ ""}
function __undoWatch(sql, undo, t) {
  const on = (x, when, body) => ++undo.triggers && sql.exec("CREATE TRIGGER " + __q(__UNDO_TRIGGER + t.n + x) + " " + when + " ON " + __q(t.name) + " BEGIN " + body + " END");
  const stop = (text) => "SELECT RAISE(ABORT, '" + ("NO_BACKUP: " + text).replace(/'/g, "''") + "')";
  const known = t.rowid || t.pk;
  if (!known || t.cols.length > __UNDO_COLS) {
    const no = stop("the table " + t.name.slice(0, 60) + (known ? " has more than " + __UNDO_COLS + " columns" : " names all of rowid, _rowid_ and oid as columns")) + ";";
    for (const [x, event] of [["i", "INSERT"], ["u", "UPDATE"], ["d", "DELETE"]]) on(x, "BEFORE " + event, no);
    return;
  }
  const limit = stop("it changes more than " + undo.b.rows.maxRows + " rows") + " WHERE (SELECT MAX(n) FROM " + __q(undo.log) + ") > " + undo.b.rows.maxRows + ";";
  const before = (note) => "INSERT INTO " + __q(undo.log) + " (tbl, id, side, note, " + __slots(t.cols.length).join(", ") + ") VALUES (" + t.n + ", " + __idSql(t, "old") + ", 'before', " + note + t.cols.map((c) => ", old." + __q(c)).join("") + "); ";
  const none = "INSERT INTO " + __q(undo.log) + " (" + ["tbl", "id", "side"].concat(t.pk.map((c) => __slot(t, c))).join(", ") + ") SELECT " + [t.n, __idSql(t, "new"), "'none'"].concat(t.pk.map((c) => "new." + __q(c))).join(", ");
  ${/* A changed id, if the new one is free (else the update fails, or skips
     the row). The first time an id is logged counts. */ ""}
  const moved = __idSql(t, "new") + " IS NOT " + __idSql(t, "old");
  const there = "SELECT 1 FROM " + __q(t.name) + " AS x WHERE " + t.pk.map((c) => "x." + __q(c) + " = new." + __q(c) + " AND ").join("") + __idSql(t, "x") + " = " + __idSql(t, "new");
  ${/* With a trigger SQLite updates the rows in another order. That shows when
     two rows of one UPDATE change unique values: one may be in the other's way */ ""}
  const unique = __uniqueColumns(sql, t), same = __all(unique.map((c) => __same("old." + __q(c), "new." + __q(c))));
  const several = !unique.length ? "" : stop("it changes unique values of several rows at once") + " WHERE NOT " + same + " AND (SELECT COUNT(*) FROM (SELECT 1 FROM " + __q(undo.log) + " WHERE n > (SELECT note FROM " + __q(undo.log) + " WHERE n = 0) AND tbl = " + t.n + " AND side = 'before' LIMIT 2)) > 1; ";
  on("i", "AFTER INSERT", none + "; " + limit);
  on("d", "BEFORE DELETE", before("'moved'") + limit);
  on("u", "BEFORE UPDATE", before("CASE WHEN " + moved + " THEN 'moved' END") + several + none + " WHERE " + moved + " AND NOT EXISTS (" + there + "); " + limit);
}
function __unwatch(sql, undo) {
  for (const t of undo.tables) for (const x of ["i", "u", "d"]) sql.exec("DROP TRIGGER IF EXISTS " + __q(__UNDO_TRIGGER + t.n + x));
}
function __lastLogged(sql, undo) { return Number(sql.exec("SELECT COALESCE(MAX(n), 0) AS n FROM " + __q(undo.log)).toArray()[0].n); }
${/** How often SQL names a table or view, other than before a column */ ""}
function __named(text, name) {
  return (text.match(new RegExp("(?<![\\w$.]|\\.[\"\x60\\[])" + __escaped(name) + "(?![\\w$]|[\"\x60\\]]?\\s*\\.)", "gi")) || []).length;
}
function __escaped(name) { return name.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&"); }
${/** Why a db.exec isn't plainly simple, so the copy comes first; or "" */ ""}
function __undoLook(undo, q) {
  const s = __bare(q).trim(), text = String(q);
  ${/* (Also in a text or a comment: telling those apart is SQLite's work) */ ""}
  if (/;[ \t\n\f\r]*[^ \t\n\f\r]/.test(text)) return "a db.exec has several statements (or a ; in a text: bind that as a parameter)";
  const odd = __undoOdd(q);
  if (odd) return odd;
  if (/^(?:select|values)\b/i.test(s) || /^pragma\s+(?:table_x?info|index_(?:list|x?info)|foreign_key_list)\s*\(/i.test(s)) return "";
  ${/* (From a table that looks the same SQLite copies the rowids too, but not with a trigger on it) */ ""}
  if (/\binsert\b[\s\S]*\bselect\s*(?:\ball\s*)?\*\s*from\b(?![\s\S]*\b(?:where|order|group|limit)\b)/i.test(s)) return "it inserts SELECT * of a whole table (with the columns named it can be recorded)";
  ${/* (The rows come in another order with a trigger: see __undoWatch) */ ""}
  if (/\bupdate\b/i.test(s) && /\bselect\b/i.test(s) && undo.objects.some((o) => /^(?:table|view)$/.test(o.type) && __named(text, o.name) > (o.type === "table" ? 1 : 0))) return "it updates a table by what it reads in that table";
  if (/^(?:insert|update|delete|with)\b/i.test(s)) return undo.virtual.some((v) => text.toLowerCase().includes(v)) ? "it writes to a virtual table (full-text search)" : "";
  if (/^create\s+(?:(?:unique\s+)?index|table|view)\b/i.test(s) || /^alter\s+table\s+\S+(?:\s*\.\s*\S+)?\s+add\s+(?!(?:constraint|check|foreign|unique|primary)\b)/i.test(s) && !/\b(?:rowid|_rowid_|oid)\b/i.test(text)) return "";
  return "it isn't a change an undo can record (" + s.split(/\s+/).slice(0, 2).join(" ").toUpperCase().slice(0, 40) + ")";
}
${/** The script's db.exec while its changes are recorded */ ""}
function __undoExec(sql, undo, q, b) {
  if (undo.failed) throw undo.failed;
  if (undo.mode !== "rows") return sql.exec(q, ...b);
  const look = __undoLook(undo, q);
  if (look) { __undoFull(sql, undo, look); return sql.exec(q, ...b); }
  const was = __undoCounts(sql);
  let cur;
  try {
    ${/* (An UPDATE or upsert sets changes() itself: only one that reads it first would see this) */ ""}
    const mark = /^\s*(?:update\b|insert\b[\s\S]*\bdo\s+update\b)/i.test(__bare(q)) && !/changes/i.test(String(q)) && !undo.counts;
    if (mark) sql.exec("UPDATE " + __q(undo.log) + " SET note = (SELECT MAX(n) FROM " + __q(undo.log) + ") WHERE n = 0");
    cur = sql.exec(q, ...b);
    if (mark) undo.extra++;
  } catch (e) {
    ${/* By the recording (a limit; a level of triggers or a foreign key more
       than SQLite takes) or by the script: again without it, so that the
       script finds what SQLite says then. (SQLite counts what triggers wrote
       also when the statement is undone.) */ ""}
    undo.extra += __undoCounts(sql).total - was.total;
    const text = String((e && e.message) || e), ours = text.match(/NO_BACKUP: ([\s\S]*?)(?:: SQLITE_[\s\S]*)?$/);
    __undoFull(sql, undo, ours ? ours[1] : "a statement failed (" + text.split(": SQLITE_")[0].slice(0, 300) + ")", was);
    return sql.exec(q, ...b);
  }
  let size = 0;
  try { size = sql.databaseSize; } catch (e) {}
  if (size > undo.checked + 2 * undo.b.rows.maxBytes) {
    undo.checked = size;
    __undoTooBig(sql, undo, undo.log);
  }
  return cur;
}
function __undoCounts(sql) { return sql.exec("SELECT total_changes() AS total, changes() AS changes, CAST(last_insert_rowid() AS TEXT) AS id").toArray()[0]; }
function __undoTooBig(sql, undo, table) {
  if (__dataBytes(sql, table, __slots(undo.width)) <= undo.b.rows.maxBytes) return false;
  __undoFull(sql, undo, "it changes more than " + __mb(undo.b.rows.maxBytes) + " of rows");
  return true;
}
${/** Halfway or at the end: a full copy of the tables as they were before the
 *  script (the log's rows in place of the changed ones), and no log. was: the
 *  counters that the script's next statement must find */ ""}
function __undoFull(sql, undo, why, was) {
  const log = __q(undo.log);
  try {
    const now = __undoCounts(sql), logged = __lastLogged(sql, undo);
    was = was || now;
    __unwatch(sql, undo);
    __checkBackups(sql, undo.points);
    const touched = new Set(sql.exec("SELECT DISTINCT tbl FROM " + log + " WHERE side != 'child'").toArray().map((r) => Number(r.tbl)));
    const from = (o) => {
      const t = undo.tables.find((x) => x.name === o.name);
      if (!t || !touched.has(t.n)) return null;
      return "SELECT " + (t.rowid ? "T." + t.rowid + ", " : "") + o.cols.map((c) => "T." + __q(c) + " AS " + __q(c)).join(", ") + " FROM " + __q(t.name) + " AS T WHERE " + __idSql(t, "T") + " NOT IN (SELECT id FROM " + log + " WHERE tbl = " + t.n + " AND side != 'child')"
        + " UNION ALL SELECT " + (t.rowid ? "id, " : "") + __slots(o.cols.length).join(", ") + " FROM " + log + " WHERE side = 'before' AND n IN (SELECT MIN(n) FROM " + log + " WHERE tbl = " + t.n + " GROUP BY id)";
    };
    undo.full = __backup(sql, undo.b, { objs: undo.objects, seq: undo.sequences, size: undo.size, why, from });
    ${/* changes() and last_insert_rowid() as they were before the copy: as many
       rows deleted, after one insert with that rowid */ ""}
    const at = "CAST('" + was.id + "' AS INTEGER)";
    sql.exec("DELETE FROM " + log);
    sql.exec("WITH RECURSIVE c (i) AS (SELECT 1 WHERE ?1 > 0 UNION ALL SELECT i + 1 FROM c WHERE i < ?1) INSERT INTO " + log + " (n, tbl) SELECT CASE WHEN " + at + " > 0 THEN " + at + " - i ELSE " + at + " + i END, 1 FROM c", was.changes);
    sql.exec("INSERT INTO " + log + " (n) VALUES (" + at + ")");
    sql.exec("DELETE FROM " + log + " WHERE tbl = 1");
    ${/* (A cursor the script left open locks a DROP: the next run does it) */ ""}
    try { sql.exec("DROP TABLE " + log); } catch (e) {}
    undo.points = __backupState(sql);
    undo.mode = "full";
    undo.extra += __undoCounts(sql).total - now.total + logged;
  } catch (e) {
    throw (undo.failed = e);
  }
}
${/** Rows of total_changes() that are the undo's, not the script's */ ""}
function __undoOwn(sql, undo) { return undo.extra + (undo.mode === "rows" ? __lastLogged(sql, undo) : 0); }

${/** After the script, in its transaction: the restore point */ ""}
function __undoDone(sql, undo) {
  if (undo.failed) throw undo.failed;
  __checkBackups(sql, undo.points);
  if (undo.mode !== "rows") return Object.assign({ kind: "full" }, undo.full);
  const made = __undoAdded(sql, undo);
  __unwatch(sql, undo);
  let why;
  ${/* (The log still has the rows of before at each point of this) */ ""}
  try { why = __undoAfter(sql, undo) || __undoFamily(sql, undo); } catch (e) { why = "an undo can't record it (" + String((e && e.message) || e).split(": SQLITE_")[0] + ")"; }
  if (why) { __undoFull(sql, undo, why); return Object.assign({ kind: "full" }, undo.full); }
  const used = new Map(sql.exec("SELECT tbl, MAX(side != 'child') AS touched FROM " + __q(undo.log) + " GROUP BY tbl").toArray().map((r) => [Number(r.tbl), Number(r.touched)]));
  const tables = undo.tables.filter((t) => t.added || t.made || used.has(t.n)).map((t) => Object.assign(t, { key: __declaredKey(sql, t.name), touched: !!(t.added || t.made || used.get(t.n)) }));
  const point = [{ type: "undo", kind: "rows", copy: undo.log, tables, made, schema: __undoSchema(sql, tables, made) }, { type: "undo", copy: "${prefix}rows_only" }];
  sql.exec("INSERT INTO ${list} (id, created_at, objects, seq) VALUES (?, ?, ?, ?)", undo.b.id, new Date(undo.b.now).toISOString(), JSON.stringify(point), JSON.stringify(undo.sequences));
  const rows = Number(sql.exec("SELECT COUNT(*) AS n FROM (SELECT DISTINCT tbl, id FROM " + __q(undo.log) + " WHERE side != 'child')").toArray()[0].n);
  return { id: undo.b.id, kind: "rows", rows, made: made.filter((o) => o.type === "table").map((o) => o.name), columns: tables.flatMap((t) => (t.added || []).map((c) => t.name + "." + c.name)) };
}
${/** What the script added to the schema: columns (as "added" of their table)
 *  and new tables, indexes and views. __undoLook let nothing else through. */ ""}
function __undoAdded(sql, undo) {
  const odd = () => new Error("NO_BACKUP: the script changed the schema in a way an undo can't record.");
  const key = (o) => o.type + ":" + o.name;
  const now = new Map(__userObjects(sql).map((o) => [key(o), o])), had = new Set(undo.objects.map(key));
  for (const o of undo.objects) {
    const is = now.get(key(o));
    if (!is) throw odd();
    if (is.sql === o.sql) continue;
    const t = undo.tables.find((x) => o.type === "table" && x.name === o.name);
    const columns = t ? __columnsOf(sql, o.name) : [];
    if (!t || t.all.some((c, i) => !columns[i] || String(columns[i].name) !== c)) throw odd();
    t.added = columns.slice(t.all.length).map((c) => ({ name: String(c.name), value: Number(c.hidden) ? null : String(c.dflt_value) }));
    t.cols = t.cols.concat(t.added.filter((c) => c.value !== null).map((c) => c.name));
  }
  const made = [...now.values()].filter((o) => !had.has(key(o))).map((o) => ({ type: o.type, name: o.name }));
  for (const o of made) if (o.type === "table") {
    undo.tables.push(Object.assign({ n: undo.tables.length, name: o.name, made: true }, __keyOf(sql, o.name) || { cols: Array(__UNDO_COLS + 1) }));
  }
  const watching = Number(sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, " + __UNDO_TRIGGER.length + ") = ?", __UNDO_TRIGGER).toArray()[0].n);
  if (watching !== undo.triggers || made.some((o) => o.type === "trigger")) throw odd();
  ${/* (The log's columns were counted before the script) */ ""}
  const width = Math.min(__UNDO_COLS, Math.max(...undo.tables.filter((t) => t.added || t.made).map((t) => t.cols.length), 0));
  for (; undo.width < width; undo.width++) sql.exec("ALTER TABLE " + __q(undo.log) + " ADD COLUMN c" + undo.width);
  return made;
}
${/** Each row with an id the script touched, as it is now, next to what that id
 *  was before; and all rows of the tables it made. Rows that ended as they
 *  were leave the log. Or the reason why the log can't hold it. */ ""}
function __undoAfter(sql, undo) {
  const log = __q(undo.log), wide = undo.tables.find((t) => (t.added || t.made) && t.cols.length > __UNDO_COLS);
  if (wide) return "the table " + wide.name.slice(0, 60) + " gets more than " + __UNDO_COLS + " columns";
  sql.exec("DELETE FROM " + log + " WHERE n = 0");
  const touched = new Set(sql.exec("SELECT DISTINCT tbl FROM " + log).toArray().map((r) => Number(r.tbl)));
  for (const t of undo.tables) {
    if (t.made) __undoLog(sql, undo.log, t, "after", "'other'", " FROM " + __q(t.name) + " AS T");
    else if (touched.has(t.n)) {
      const ids = "(SELECT id, MIN(n) AS first, MAX(note IS 'moved') AS moved FROM " + log + " WHERE tbl = " + t.n + " GROUP BY id)";
      const here = t.rowid ? "T." + t.rowid + " = S.id" : __byKey(t, t.pk) + " AND " + __idSql(t, "T") + " = S.id";
      __undoLog(sql, undo.log, t, "after", "CASE WHEN Ids.moved OR S.side = 'none' THEN 'other' END",
        " FROM " + ids + " AS Ids JOIN " + log + " AS S ON S.n = Ids.first JOIN " + __q(t.name) + " AS T ON " + here);
    }
  }
  if (__lastLogged(sql, undo) > 2 * undo.b.rows.maxRows) return "it changes more than " + undo.b.rows.maxRows + " rows";
  sql.exec("DELETE FROM " + log + " WHERE side IN ('before', 'none') AND n NOT IN (SELECT MIN(n) FROM " + log + " GROUP BY tbl, id)");
  for (const t of undo.tables) if (touched.has(t.n) && !t.added) {
    const same = __all(__slots(t.cols.length).map((c) => __same("New." + c, "Old." + c)));
    const pairs = " FROM " + log + " AS New JOIN " + log + " AS Old ON Old.tbl = New.tbl AND Old.id = New.id WHERE New.tbl = " + t.n + " AND New.side = 'after' AND Old.side = 'before' AND " + same;
    sql.exec("DELETE FROM " + log + " WHERE n IN (SELECT New.n" + pairs + " UNION ALL SELECT Old.n" + pairs + ")");
  }
  sql.exec("DELETE FROM " + log + " WHERE side = 'none'");
  return "";
}
${/** Rows of a table (T in `from`) into the log, as they are */ ""}
function __undoLog(sql, log, t, side, note, from) {
  sql.exec("INSERT INTO " + __q(log) + " (tbl, id, side, note, found, " + __slots(t.cols.length).join(", ") + ") SELECT " + [t.n, __idSql(t, "T"), "'" + side + "'", note, t.rowid ? "T." + t.rowid : "1"].concat(t.cols.map((c) => "T." + __q(c))).join(", ") + from);
}
${/** The relatives of the rows it changed: children it left alone (to know
 *  later which were saved since), and what its rows' parents were like */ ""}
function __undoFamily(sql, undo) {
  const log = __q(undo.log), table = (name) => undo.tables.find((t) => t.name === name);
  const touched = new Set(sql.exec("SELECT DISTINCT tbl FROM " + log).toArray().map((r) => Number(r.tbl)));
  for (const link of __links(sql)) {
    const parent = table(link.parent), child = table(link.child);
    if (parent && touched.has(parent.n)) {
      if (link.to.some((c) => !parent.cols.includes(c))) return "a foreign key refers to a column an undo can't record";
      const loggable = child && child.cols.length <= __UNDO_COLS && (child.rowid || child.pk);
      if (loggable) __undoLog(sql, undo.log, child, "child", "NULL", __newChildren(link, parent, child, undo.log));
    }
    if (!child || !touched.has(child.n) || link.from.some((c) => !child.cols.includes(c))) continue;
    ${/* No parent already: the row may come back without one */ ""}
    sql.exec("UPDATE " + log + " AS S SET note = COALESCE(note, '') || 'orphan " + link.id + ";' WHERE tbl = " + child.n + " AND side = 'before'"
      + " AND NOT EXISTS (SELECT 1 FROM " + __q(link.parent) + " AS P WHERE " + __isParent(link, child) + ")");
    const rowid = (__keyOf(sql, link.parent) || {}).rowid;
    if (rowid) {
      const now = "SELECT MAX(" + rowid + ") AS id FROM " + __q(link.parent);
      const deleted = "SELECT MAX(id) FROM " + log + " WHERE side = 'before' AND tbl = " + (parent ? parent.n : -1);
      ${/* (As text: JS would round a big one) */ ""}
      link.highest = sql.exec("SELECT CAST(COALESCE(MAX(id), 0) AS TEXT) AS id FROM (" + now + " UNION ALL " + deleted + ")").toArray()[0].id;
    }
    (child.parents = child.parents || []).push(Object.assign(link, { rowid }));
  }
  const big = (side) => __dataBytes(sql, undo.log, __slots(undo.width), "SELECT * FROM " + log + " WHERE side = '" + side + "'") > undo.b.rows.maxBytes;
  return ["before", "after", "child"].some(big) ? "it changes more than " + __mb(undo.b.rows.maxBytes) + " of rows" : "";
}
function __isParent(link, child) { return __all(link.to.map((c, i) => "P." + __q(c) + " = +S." + __slot(child, link.from[i]))); }
${/** The rows of child that belong to a row of parent the script added, or to a
 *  key it gave to another row, and that aren't as it left them */ ""}
function __newChildren(link, parent, child, log) {
  const ofParent = __all(link.to.map((c, i) => "P." + __q(c) + " = " + link.bare[i] + "T." + __q(link.from[i])));
  const isNew = parent.rowid ? "P." + parent.rowid + " = New.found" : "New.found IS NOT NULL AND " + __all(parent.pk.map((c) => "P." + __q(c) + " = New." + __slot(parent, c)));
  const sameKey = __all(link.to.map((c) => __same("New." + __slot(parent, c), "Old." + __slot(parent, c))));
  return " FROM " + __q(link.child) + " AS T JOIN " + __q(link.parent) + " AS P ON " + ofParent
    + " JOIN " + __q(log) + " AS New ON New.tbl = " + parent.n + " AND New.side = 'after' AND " + isNew
    + " LEFT JOIN " + __q(log) + " AS Old ON Old.tbl = New.tbl AND Old.side = 'before' AND Old.id = New.id"
    + " WHERE (New.note IS 'other' OR NOT " + sameKey + ")" + (child ? " AND NOT " + __inLog(child, log, "'after', 'child'") : "");
}
${/** What an undo needs to find as the script left it: the SQL of each table it
 *  touched, of what it made, and of every index, trigger and view on them */ ""}
function __undoSchema(sql, tables, made) {
  const names = tables.filter((t) => t.touched).map((t) => t.name.toLowerCase()), own = made.map((o) => o.name.toLowerCase());
  const mentions = (list) => { const word = list.length ? new RegExp("(?:^|[^\\w$])(?:" + list.map(__escaped).join("|") + ")(?:[^\\w$]|$)", "i") : null; return (o) => !!word && word.test(String(o.sql)); };
  const any = mentions(names.concat(own)), mine = mentions(own);
  return __userObjects(sql).filter((o) => names.includes(String(o.tbl_name).toLowerCase()) || (/^(view|trigger)$/.test(o.type) ? any(o) : mine(o))).map((o) => [o.type + " " + o.name, o.sql]);
}

// ---------- Undo ----------

${/** The restore point of a run recorded by row, or null (a full copy, or none) */ ""}
function __undoPoint(sql, id) {
  const row = __exists(sql, "${list}") ? sql.exec("SELECT * FROM ${list} WHERE id = ?", id).toArray()[0] : null;
  const objects = row ? JSON.parse(row.objects) : [];
  if (!objects[0] || objects[0].kind !== "rows") return null;
  if (!__exists(sql, objects[0].copy)) throw new Error("NO_RESTORE_POINT: a part of this restore point is missing.");
  return Object.assign({ id, objects, sequences: JSON.parse(row.seq || "[]"), log: objects[0].copy }, objects[0]);
}
${/** Work on the whole database with foreign keys off: their actions would
 *  delete or change rows saved since (and a DROP TABLE runs them). SQLite
 *  switches them only between transactions, so the object's other events
 *  wait until they are on again. */ ""}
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
    try { return fn(); } finally {
      if (on) {
        if (storage.sync) await storage.sync();
        sql.exec("PRAGMA foreign_keys = ON");
      }
    }
  };
  if (!ctx || typeof ctx.blockConcurrencyWhile !== "function") return work();
  ${/* (A callback that throws would reset the object) */ ""}
  const out = await ctx.blockConcurrencyWhile(async () => { try { return { ok: await work() }; } catch (e) { return { error: e }; } });
  if (out.error) throw out.error;
  return out.ok;
}
${/** Undo a run recorded by row: everything, or nothing and why */ ""}
function __undoRows(storage, point) {
  ${/* Asked again, as the answer got lost: the same answer */ ""}
  if (point.done) return point.done;
  return storage.transactionSync(() => {
    const sql = storage.sql, touched = point.tables.filter((t) => t.touched);
    __undoCheckSchema(sql, point);
    for (const t of point.tables) __undoFind(sql, point.log, t);
    for (const t of touched) __undoCheckRows(sql, point.log, t);
    __undoCheckChildren(sql, point);
    const triggers = __userObjects(sql).filter((o) => o.type === "trigger");
    for (const o of triggers) sql.exec("DROP TRIGGER " + __q(o.name));
    for (const t of touched) if (!t.made) sql.exec("DELETE FROM " + __q(t.name) + " AS T WHERE " + __inLog(t, point.log, "'after'"));
    for (const type of ["index", "view", "table"]) for (const o of point.made) if (o.type === type) sql.exec("DROP " + type + " " + __q(o.name));
    for (const t of touched) if (!t.made) __undoPutBack(sql, point.log, t);
    for (const t of touched) __undoCheckParents(sql, point, t);
    for (const o of triggers) sql.exec(o.sql);
    for (const t of touched) __undoDropColumns(sql, t);
    __undoSequences(sql, point, touched);
    point.objects[0].done = { kind: "rows" };
    sql.exec("UPDATE ${list} SET objects = ? WHERE id = ?", JSON.stringify(point.objects), point.id);
    return point.objects[0].done;
  });
}
function __cant(text) { return new Error("CANT_UNDO: " + text); }
${/** A name or a key, to put in a sentence */ ""}
function __plain(v) {
  const s = v === null ? "NULL" : String(v);
  if (/^[\w.@+-]{1,40}$/.test(s)) return s;
  return '"' + s.slice(0, 40).replace(/[^\p{L}\p{N} .,:@+_#/-]/gu, "?") + (s.length > 40 ? "..." : "") + '"';
}
${/** "2 rows of orders (o1, o2)", or "" for none. live: rows of the table (as
 *  T), else of the log (as S) */ ""}
function __rowsText(sql, table, live, from) {
  const n = Number(sql.exec("SELECT COUNT(*) AS n" + from).toArray()[0].n);
  if (!n) return "";
  const key = table.key ? table.key.cols.map((c) => (live ? "T." + __q(c) : "S." + __slot(table, c))) : [live ? "T." + (table.rowid || "rowid") : "S.id"];
  const ids = sql.exec("SELECT " + key.map((c, i) => "substr(CAST(" + c + " AS TEXT), 1, 41) AS k" + i).join(", ") + from + " LIMIT 5").toArray().map((r) => Object.values(r).map(__plain).join(" / "));
  return n + (n === 1 ? " row of " : " rows of ") + __plain(table.name) + " (" + ids.join(", ") + (n > ids.length ? " and " + (n - ids.length) + " more" : "") + ")";
}
const __one = (text) => text.startsWith("1 ");

${/** Rule 4 */ ""}
function __undoCheckSchema(sql, point) {
  const was = new Map(point.schema), now = new Map(__undoSchema(sql, point.tables, point.made));
  const name = (key) => "the " + key.slice(0, key.indexOf(" ")) + " " + __plain(key.slice(key.indexOf(" ") + 1));
  const diff = [...was.keys()].filter((k) => now.get(k) !== was.get(k)).map((k) => name(k) + (now.has(k) ? " was changed" : " is gone")).concat([...now.keys()].filter((k) => !was.has(k)).map((k) => name(k) + " is new"));
  if (diff.length) throw __cant(diff.slice(0, 5).join(", ") + (diff.length > 5 ? " and " + (diff.length - 5) + " more" : ""));
}
${/** Where the rows of after the script are now, if they are still the same: at
 *  their rowid, or by their own key */ ""}
function __undoFind(sql, log, t) {
  const rows = " WHERE tbl = " + t.n + " AND side IN ('after', 'child')";
  sql.exec("UPDATE " + __q(log) + " SET found = NULL" + rows);
  if (String(__columns(sql, t.name)) !== String(t.cols)) return;
  const find = (how) => sql.exec("UPDATE " + __q(log) + " AS S SET found = (SELECT " + (t.rowid ? "T." + t.rowid : "1") + " FROM " + __q(t.name) + " AS T WHERE " + how + " AND " + __equal(t) + ")" + rows + " AND found IS NULL");
  if (t.rowid) find("T." + t.rowid + " = S.id");
  if (t.key && !t.alias) find(__byKey(t, t.key.cols, t.key.collate));
}
${/** Rule 2; and nothing was saved in what the script added */ ""}
function __undoCheckRows(sql, log, t) {
  const changed = __rowsText(sql, t, false, " FROM " + __q(log) + " AS S WHERE tbl = " + t.n + " AND side = 'after' AND found IS NULL");
  if (changed) throw __cant(changed + (__one(changed) ? " was" : " were") + " changed or deleted");
  const others = " FROM " + __q(t.name) + " AS T WHERE NOT " + __inLog(t, log, "'after'");
  const extra = t.made ? __rowsText(sql, t, true, others) : "";
  if (extra) throw __cant(extra + (__one(extra) ? " was" : " were") + " saved in a table the script made");
  ${/* (DEFAULT 1.50 in a TEXT column: '1.50' in the rows there already, '1.5'
     in a new one) */ ""}
  for (const c of t.added || []) {
    ${/* (Without single quotes SQLite took the text itself; here it would be a
       column) */ ""}
    if (/^(?!x'|(?:null|true|false)$)[^\d'(+.-]/i.test(c.value || "")) throw __cant("the column " + __plain(c.name) + " the script added to " + __plain(t.name) + " can't be checked: its default " + __plain(c.value.replace(/["\x60[\]]/g, "")) + " isn't in single quotes");
    const filled = c.value === null ? "" : __rowsText(sql, t, true, others + " AND NOT (T." + __q(c.name) + " IS (" + c.value + ") OR CAST(T." + __q(c.name) + " AS TEXT) IS '" + c.value.replace(/'/g, "''") + "')");
    if (filled) throw __cant(filled + " got a value in " + __plain(c.name) + ", a column the script added");
  }
}
${/** Rule 5, for rows saved since */ ""}
function __undoCheckChildren(sql, point) {
  for (const link of __links(sql)) {
    const parent = point.tables.find((t) => t.touched && t.name === link.parent), child = point.tables.find((t) => t.name === link.child);
    if (!parent) continue;
    const key = child || Object.assign({ key: __declaredKey(sql, link.child), name: link.child }, __keyOf(sql, link.child));
    const rows = __rowsText(sql, key, true, __newChildren(link, parent, child, point.log));
    if (rows) throw __cant(rows + (__one(rows) ? " was saved, and belongs" : " were saved, and belong") + " to a row of " + __plain(parent.name) + " that the script added or gave its key");
  }
}
${/** Rule 3: the rows as before the script, each with its old rowid if that is
 *  free (a table with a key of its own doesn't need it) */ ""}
function __undoPutBack(sql, log, t) {
  const cols = t.cols.filter((c) => !(t.added || []).some((a) => a.name === c)), rowid = t.rowid && !t.alias;
  const rows = " FROM " + __q(log) + " AS S WHERE tbl = " + t.n + " AND side = 'before'";
  if (rowid) sql.exec("UPDATE " + __q(log) + " AS S SET found = CASE WHEN EXISTS (SELECT 1 FROM " + __q(t.name) + " AS T WHERE T." + t.rowid + " = S.id) THEN NULL ELSE id END WHERE tbl = " + t.n + " AND side = 'before'");
  ${/* (OR ABORT: also when the table says ON CONFLICT REPLACE, which would take
     a newer row away. Those without a rowid last: they get a free one.) */ ""}
  const put = "INSERT OR ABORT INTO " + __q(t.name) + " (" + (rowid ? [t.rowid] : []).concat(cols.map(__q)).join(", ") + ") SELECT " + (rowid ? ["found"] : []).concat(cols.map((c) => __slot(t, c))).join(", ") + rows;
  const order = " ORDER BY found IS NULL, n";
  ${/* (A table without a key, and its rowid given out again) */ ""}
  if (!t.key) { const taken = __rowsText(sql, t, false, rows + " AND found IS NULL"); if (taken) throw __cant((__one(taken) ? "a new row" : "new rows") + " took the place of " + taken); }
  try { sql.exec(put + order); return; } catch (e) { if (!/constraint/i.test(String(e && e.message))) throw e; }
  const taken = [];
  for (const r of sql.exec("SELECT n" + rows + order).toArray()) try { sql.exec(put + " AND n = ?", r.n); } catch (e) { taken.push(Number(r.n)); }
  throw __cant("the key, or another unique value, of " + __rowsText(sql, t, false, rows + " AND n IN (SELECT value FROM json_each('" + JSON.stringify(taken) + "'))") + " is in use again");
}
${/** Rule 5, for rows put back: the parent is there, and was there at the time */ ""}
function __undoCheckParents(sql, point, t) {
  const log = __q(point.log);
  for (const link of t.parents || []) {
    const from = link.from.map((c) => __slot(t, c)), parent = point.tables.find((x) => x.touched && x.name === link.parent);
    ${/* A parent of then, or one put back too */ ""}
    let ofThen = "";
    if (link.rowid) {
      const key = link.to.map((c) => "P." + __q(c)).join(", ");
      const putBack = parent ? "SELECT " + link.to.map((c) => __slot(parent, c)).join(", ") + " FROM " + log + " WHERE tbl = " + parent.n + " AND side = 'before'" : "";
      ofThen = " AND (P." + link.rowid + " <= " + link.highest + (parent ? " OR (" + key + ") IN (" + putBack + ")" : "") + ")";
    }
    ${/* Not: a row that had this parent after the script too, or had none already */ ""}
    const sameParent = __all(from.map((c) => __same("New." + c, "S." + c)));
    const rows = !__exists(sql, link.parent) ? "" : __rowsText(sql, t, false, " FROM " + log + " AS S LEFT JOIN " + log + " AS New ON New.tbl = S.tbl AND New.side = 'after' AND New.id = S.id AND " + sameParent
      + " WHERE S.tbl = " + t.n + " AND S.side = 'before' AND New.n IS NULL AND instr(COALESCE(S.note, ''), 'orphan " + link.id + ";') = 0"
      + " AND " + __all(from.map((c) => "S." + c + " IS NOT NULL"))
      + " AND NOT EXISTS (SELECT 1 FROM " + __q(link.parent) + " AS P WHERE " + __isParent(link, t) + ofThen + ")");
    if (rows) throw __cant(rows + (__one(rows) ? " belongs" : " belong") + " to a row of " + __plain(link.parent) + " that is gone or was made anew");
  }
}
function __undoDropColumns(sql, t) {
  if (!t.added) return;
  try { for (const c of t.added.slice().reverse()) sql.exec("ALTER TABLE " + __q(t.name) + " DROP COLUMN " + __q(c.name)); } catch (e) { throw __cant("the columns the script added to " + __plain(t.name) + " can't be taken out again"); }
  if (sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", t.name).toArray()[0].sql !== t.sql) throw __cant("SQLite can't give the table " + __plain(t.name) + " back its old columns");
}
${/** AUTOINCREMENT goes on from where it is; a script may have put it lower */ ""}
function __undoSequences(sql, point, touched) {
  for (const s of point.sequences) {
    if (!touched.some((t) => t.name === s.name) || sql.exec("SELECT 1 FROM sqlite_sequence WHERE name = ? AND seq >= ?", s.name, s.seq).toArray().length) continue;
    sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", s.name);
    sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", s.name, s.seq);
  }
}

// ---------- The data from before, for a correcting script ----------

${/** One row, as a list of these columns; null: there is none */ ""}
function __oneRow(sql, columns, from) {
  const row = sql.exec("SELECT " + columns.map((c, i) => c + " AS c" + i).join(", ") + " FROM " + from).toArray()[0];
  return row ? columns.map((c, i) => row["c" + i]) : null;
}
${/** Row r of the log (n, side) with its other side, and as it is now: lists of
 *  values by column, and which are the same as after the script. null: its
 *  other side shows it already. */ ""}
function __readRow(sql, point, t, r) {
  const log = __q(point.log), key = t.key && !t.alias ? t.key.cols : null, of = (alias) => t.cols.map((c) => alias + "." + __slot(t, c));
  const pair = key ? __all(key.map((c) => "Other." + __slot(t, c) + " = S." + __slot(t, c))) : "Other.id = S.id";
  const other = __oneRow(sql, ["Other.n"], log + " AS S JOIN " + log + " AS Other ON Other.tbl = S.tbl AND Other.side = '" + (r.side === "before" ? "after" : "before") + "' AND " + pair + " WHERE S.n = " + r.n);
  if (r.side === "after" && other) return null;
  const [was, left] = r.side === "before" ? [r.n, other && other[0]] : [null, r.n];
  ${/* (JSON has no number past 2^53, nor infinity: as SQL writes them) */ ""}
  const value = (v) => "CASE WHEN typeof(" + v + ") = 'integer' AND " + v + " NOT BETWEEN -9007199254740991 AND 9007199254740991 OR typeof(" + v + ") = 'real' AND abs(" + v + ") = 9e999 THEN quote(" + v + ") ELSE " + v + " END";
  const typed = (v) => "typeof(" + v + ") || ' ' || quote(" + v + ")";
  const here = key ? __byKey(t, key, t.key.collate) : t.rowid ? "T." + t.rowid + " = S.id" : __byKey(t, t.pk);
  const own = t.cols.map((c) => "T." + __q(c)), after = of("A"), logged = (n) => log + " AS A WHERE A.n = " + n;
  const live = log + " AS S" + (left ? " JOIN " + log + " AS A ON A.n = " + left : "") + " JOIN " + __q(t.name) + " AS T ON " + here + " WHERE S.n = " + r.n;
  const row = { before: was && __oneRow(sql, after.map(value), logged(was)), after: left && __oneRow(sql, after.map(value), logged(left)), now: null, changed: null, since: null };
  if (was && left) row.changed = __oneRow(sql, of("S").map((c, i) => "NOT " + __same(c, after[i])), log + " AS S JOIN " + log + " AS A ON A.n = " + left + " WHERE S.n = " + was);
  try {
    row.now = __oneRow(sql, own.map(value), live);
    if (row.now && left) row.since = __oneRow(sql, own.map((c, i) => "NOT " + __same(c, after[i])), live);
  } catch (e) { row.now = "its table changed"; }
  const id = __oneRow(sql, ["CAST(id AS TEXT)"], logged(r.n))[0];
  row.key = t.key ? t.key.cols.map((c) => [c, (row.before || row.after)[t.cols.indexOf(c)]]) : [[t.rowid, id]];
  ${/* 1 and 1.0, or 5 and '5', look the same in JSON: with their types then */ ""}
  for (let i = 0; i < t.cols.length; i++) {
    if (!(row.changed && row.changed[i] && row.before[i] === row.after[i]) && !(row.since && row.since[i] && row.now[i] === row.after[i])) continue;
    if (was) row.before[i] = __oneRow(sql, [typed(after[i])], logged(was))[0];
    row.after[i] = __oneRow(sql, [typed(after[i])], logged(left))[0];
    if (row.since) row.now[i] = __oneRow(sql, [typed(own[i])], live)[0];
  }
  return row;
}
${/** A row as the answer has it. most: the longest value to show; of a longer
 *  one, its size and if it differs. Of a changed row only what differs. */ ""}
function __showRow(t, row, most) {
  const show = (v, differs, max) => {
    const blob = v instanceof ArrayBuffer;
    if (!blob && (typeof v !== "string" || v.length <= max)) return v;
    if (blob && v.byteLength <= Math.min(1000, max / 2)) return "x'" + [...new Uint8Array(v)].map((b) => b.toString(16).padStart(2, "0")).join("") + "'";
    return "(" + (blob ? "blob, " + v.byteLength + " bytes" : "text, " + v.length + " characters") + (differs === undefined ? "" : differs ? ": differs from after" : ": same as after") + ")";
  };
  const added = (t.added || []).map((c) => c.name);
  const side = (values, differs, not) => {
    if (!Array.isArray(values)) return values;
    const out = {};
    t.cols.forEach((c, i) => { if (!not.includes(c) && (!row.changed || row.changed[i] || (row.since && row.since[i]))) out[c] = show(values[i], differs ? !!differs[i] : undefined, most); });
    return out;
  };
  const untouched = row.since && !row.since.some(Boolean);
  return {
    table: t.name, key: Object.fromEntries(row.key.map(([c, v]) => [c, show(v, undefined, 2000)])),
    before: side(row.before, row.changed, added), after: side(row.after, null, []), now: untouched ? "as after" : side(row.now, row.since, [])
  };
}
${/** The rows of a run, a page at a time: each as before the script, after it
 *  and now. from: where the page before ended. A page is at most maxBytes (as
 *  JSON): the values of one big row are made to fit. */ ""}
function __undoRead(sql, point, from, maxBytes) {
  const rows = [];
  let bytes = 0, next = null, last = 0;
  for (const r of sql.exec("SELECT n, tbl, side FROM " + __q(point.log) + " WHERE side != 'child' AND n > ? ORDER BY n", from)) {
    const t = point.tables.find((x) => x.n === Number(r.tbl)), row = __readRow(sql, point, t, r);
    if (!row) continue;
    let shown, size;
    for (let most = maxBytes; most > 20; most >>= 1) {
      shown = __showRow(t, row, most);
      size = JSON.stringify(shown).length;
      if (size <= maxBytes) break;
    }
    if (rows.length && (rows.length >= 200 || bytes + size > maxBytes)) { next = last; break; }
    rows.push(shown);
    bytes += size;
    last = Number(r.n);
  }
  return { next, rows };
}
${/** One value of such a row, however long: part 1, 2, ... of it before, after
 *  and now. want: { table, key, column, part }, key as __undoRead gave it. */ ""}
function __undoReadValue(sql, point, want, maxBytes) {
  const t = point.tables.find((x) => x.name === want.table), i = t ? t.cols.indexOf(want.column) : -1;
  if (i < 0) throw new Error(t ? "no column " + __plain(want.column) + " of " + __plain(t.name) + " in this run." : "this run touched no table " + __plain(want.table) + ".");
  const names = t.key ? t.key.cols : [t.rowid], given = names.map((c) => (want.key || {})[c]);
  if (given.includes(undefined)) throw new Error("key must have " + names.map(__plain).join(", ") + ", as the rows of this run show it.");
  const key = names.map((c) => (t.key ? "S." + __slot(t, c) : "CAST(S.id AS TEXT)"));
  const find = (columns, values) => sql.exec("SELECT n, side FROM " + __q(point.log) + " AS S WHERE tbl = " + t.n + " AND side != 'child' AND " + __all(columns.map((c) => c + " IS ?")) + " ORDER BY side != 'before' LIMIT 1", ...values).toArray()[0];
  ${/* As it is; else as it was shown (a blob, a big number) */ ""}
  const r = find(key, given) || find(key.map((c) => "CASE typeof(" + c + ") WHEN 'blob' THEN 'x''' || lower(hex(" + c + ")) || '''' ELSE CAST(" + c + " AS TEXT) END"), given.map((v) => (v === null ? null : String(v))));
  const row = r && __readRow(sql, point, t, r);
  if (!row) throw new Error("no such row of " + __plain(t.name) + " in this run.");
  return __parts(row, i, Number(want.part) || 1, maxBytes);
}
${/** Part of a value on each side. A part is as long as fits three times in an
 *  answer, and never ends inside a character. */ ""}
function __parts(row, i, part, maxBytes) {
  const sides = {};
  for (const side of ["before", "after", "now"]) sides[side] = Array.isArray(row[side]) ? { value: row[side][i] } : row[side];
  if (row.since && !row.since[i]) sides.now = "as after";
  const long = Object.values(sides).filter((s) => s && (typeof s.value === "string" || s.value instanceof ArrayBuffer)).map((s) => s.value);
  let size = maxBytes >> 2;
  const at = (v, n) => (/[\udc00-\udfff]/.test(v.charAt(n * size)) ? n * size + 1 : n * size), text = (v, n) => v.slice(at(v, n), at(v, n + 1));
  const bytes = () => size * 0.75, count = (v) => (typeof v === "string" ? v.length / size : v.byteLength / bytes());
  const fits = () => long.every((v) => { for (let n = 0; typeof v === "string" && n * size < v.length; n++) if (JSON.stringify(text(v, n)).length > maxBytes * 0.3) return false; return true; });
  while (size > 64 && !fits()) size >>= 1;
  const parts = Math.max(1, ...long.map((v) => Math.ceil(count(v))));
  if (!(part >= 1 && part <= parts)) throw new Error("that value has " + parts + (parts === 1 ? " part." : " parts."));
  for (const s of Object.values(sides)) {
    const v = s && s.value;
    if (v instanceof ArrayBuffer) { delete s.value; s.bytes = v.byteLength; s.base64 = __b64e(v.slice((part - 1) * bytes(), part * bytes())); }
    else if (typeof v === "string") { delete s.value; s.characters = v.length; s.text = text(v, part - 1); }
  }
  return { part, parts, value: sides };
}
`;
