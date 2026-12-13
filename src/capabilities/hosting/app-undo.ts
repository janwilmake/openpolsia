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
// What it can't see: UNDO_NOT_SEEN in app-scripts.ts, on the founder's card. (A
// parent's number given out again is seen only when it is higher than any at
// the end of the script.)
//
// Recording must not change what a script does. Triggers can: SQLite then takes
// rows in another order, and moves last_insert_rowid() between them. So only
// this is recorded (__undoPlan), where neither can show:
//   - one statement per db.exec: INSERT INTO t ... VALUES, UPDATE t SET ...,
//     DELETE FROM t; or one that only reads;
//   - its values and conditions are literals, parameters and the row's own
//     columns, with plain operators and the functions of __FUNCTIONS;
//   - an upsert of one row; an UPDATE of a key or unique value of one row;
//   - the table, and each one its foreign keys reach, is an ordinary one
//     (__undoTable says why not): without triggers of the app.
// Before anything else, and when a statement fails, the tables are copied as
// they were before the script (__backup in app-runtime.ts), and the rest runs
// without any of this, as it would without an undo. No room for that copy:
// NO_BACKUP, and the whole script is undone. When in doubt: the copy.
//
// Recorded: three triggers on each table a statement can reach log every row
// it is about to change, as it was. At the end the log keeps each row twice,
// before and after, and only if it changed. A statement over the limits fails
// before it did anything.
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
 *    tbl    the table's number; id: the row's rowid
 *    side   "before" the script, "none" (no row had that id), "after" it, or
 *           "child": a row it left alone, that belongs to a row it changed
 *    note   "moved": the row with this id was deleted or got another; "other":
 *           this id belongs to another row than before the script
 *    found  the rowid the row has now
 *    c0...  its values */
export const rowUndoSource = (list: string, prefix: string) => String.raw`const __UNDO_COLS = 94;
const __UNDO_TRIGGER = "_openpolsia_undo_";
${/** a AND b AND ..., nested as flat as it goes (SQLite's depth limit is 100) */ ""}
function __all(list) {
  if (list.length < 2) return list[0] || "1";
  const m = list.length >> 1;
  return "(" + __all(list.slice(0, m)) + " AND " + __all(list.slice(m)) + ")";
}
${/** The same value: type and bytes, whatever the column's collation */ ""}
function __same(a, b) { return "(typeof(" + a + ") = typeof(" + b + ") AND +" + a + " IS +" + b + " COLLATE BINARY)"; }
function __slots(n) { return Array.from({ length: n }, (_, i) => "c" + i); }
${/** Where the log has a column of a table */ ""}
function __slot(table, column) { return "c" + table.cols.indexOf(column); }
function __columnsOf(sql, name) { return sql.exec("PRAGMA table_xinfo(" + __q(name) + ")").toArray(); }
${/** rowid: the name a table's rowid can be read by (null: WITHOUT ROWID, or
 *  columns took all three names); alias: the column that is the rowid */ ""}
function __keyOf(sql, name) {
  const info = __columnsOf(sql, name), names = info.map((c) => String(c.name).toLowerCase()), pk = info.filter((c) => Number(c.pk) > 0);
  const table = sql.exec("SELECT wr FROM pragma_table_list(?) WHERE schema = 'main'", name).toArray()[0];
  if (table && Number(table.wr)) return { rowid: null, alias: null };
  ${/* INTEGER PRIMARY KEY is the rowid (with DESC it isn't, and has an index) */ ""}
  const alias = pk.length === 1 && /^integer$/i.test(pk[0].type) && !sql.exec("PRAGMA index_list(" + __q(name) + ")").toArray().some((i) => i.origin === "pk") ? String(pk[0].name) : null;
  return { rowid: ["rowid", "_rowid_", "oid"].find((r) => !names.includes(r)) || null, alias };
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
${/** T has the key that S holds */ ""}
function __byKey(table) { return __all(table.key.cols.map((c, i) => "T." + __q(c) + " = S." + __slot(table, c) + table.key.collate[i])); }
function __equal(table) { return __all(table.cols.map((c) => __same("T." + __q(c), "S." + __slot(table, c)))); }
${/** T is a row the log found */ ""}
function __inLog(table, log, sides) {
  return "T." + table.rowid + " IN (SELECT found FROM " + __q(log) + " WHERE tbl = " + table.n + " AND side IN (" + sides + ") AND found IS NOT NULL)";
}
${/** The declared foreign keys of the database: child and parent table, their
 *  columns, and if it changes the child's rows by itself (acts) */ ""}
function __links(sql) {
  const links = new Map(), tables = new Map(__userObjects(sql).filter((o) => o.type === "table").map((o) => [o.name.toLowerCase(), o.name]));
  for (const f of sql.exec('SELECT m.name AS child, f.id, f.seq, f."table" AS parent, f."from" AS source, f."to" AS target, f.on_update || f.on_delete AS does FROM sqlite_master AS m JOIN pragma_foreign_key_list(m.name) AS f WHERE m.type = \'table\' AND substr(m.name, 1, 4) != \'_cf_\' ORDER BY m.name, f.id, f.seq').toArray()) {
    const parent = tables.get(String(f.parent).toLowerCase()), id = f.child + "|" + f.id;
    if (!parent) continue;
    const link = links.get(id) || { id: Number(f.id), child: f.child, parent, acts: /cascade|set/i.test(f.does), from: [], to: [], bare: [] };
    const columns = __columnsOf(sql, parent), pk = columns.find((c) => Number(c.pk) === Number(f.seq) + 1);
    const target = f.target === null ? pk : columns.find((c) => String(c.name).toLowerCase() === String(f.target).toLowerCase());
    link.from.push(String(f.source));
    link.to.push(target ? String(target.name) : null);
    ${/* SQLite compares them as the parent's type. So without the child's own
       (+), unless it is the same: then an index of the child can be used */ ""}
    const source = __columnsOf(sql, f.child).find((c) => String(c.name).toLowerCase() === String(f.source).toLowerCase());
    link.bare.push(target && source && String(source.type).toLowerCase() === String(target.type).toLowerCase() ? "" : "+");
    links.set(id, link);
  }
  return [...links.values()].filter((l) => !l.to.includes(null));
}
function __sequences(sql) {
  try { return __exists(sql, "sqlite_sequence") ? sql.exec("SELECT name, seq FROM sqlite_sequence").toArray() : []; } catch (e) { return []; }
}

// ---------- What is recorded ----------

${/** SQLite's tokens: space and comments, text, names, numbers, parameters */ ""}
const __TOKENS = /[ \t\n\f\r]+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|x'[\da-f]*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]|[a-z_\x80-\uffff][\w$\x80-\uffff]*|0x[\da-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|\?\d*|->>?|\|\||<<|>>|[<>=!]=|<>|[\s\S]/gi;
${/** A literal, a parameter or an operator */ ""}
const __PLAIN = /^(?:x?'[\s\S]*'|\.?\d.*|\?\d*|[-+*\/%=<>&|~,]|\|\||<<|>>|[<>=!]=|<>)$/i;
const __WORDS = /^(?:and|or|not|is|null|in|between|like|glob|escape|case|when|then|else|end|true|false)$/;
${/** Each gives the same for the same values, reads nothing else, and is called
 *  for one row */ ""}
const __FUNCTIONS = /^(?:abs|cast|coalesce|ifnull|length|lower|ltrim|nullif|replace|round|rtrim|substr|trim|upper)$/;
${/** Never a column, unless in quotes */ ""}
const __NOT_COLUMN = /^(?:collate|exists|filter|from|limit|match|on|order|over|regexp|returning|select|set|where)$/;
${/** What a SELECT would see of the recording */ ""}
const __OURS = /total_changes|sqlite_|dbstat|_openpolsia_|pragma_(?!(?:table_x?info|index_(?:list|x?info)|foreign_key_list)\b)/i;
const __READS = /^(?:table_x?info|index_(?:list|x?info)|foreign_key_list)$/;
${/** As SQLite compares names: A to Z only */ ""}
function __fold(s) { return String(s === null || s === undefined ? "\0" : s).replace(/[A-Z]/g, (c) => c.toLowerCase()); }
${/** The name a token stands for, or null */ ""}
function __ident(token) {
  const t = token || "", end = t[0];
  if (end === "[") return t.slice(1, -1);
  if (t.length > 1 && (end === '"' || end === "\x60")) return t.slice(1, -1).split(end + end).join(end);
  return /^[a-z_\x80-\uffff]/i.test(t) && !/'$/.test(t) ? t : null;
}
${/** What one db.exec can change: { tables: the ones it can reach, mark: it may
 *  change a key or unique value }; or { why } it isn't recorded */ ""}
function __undoPlan(sql, undo, q) {
  const all = (q.match(__TOKENS) || []).filter((t) => !/^[ \t\n\f\r]/.test(t));
  ${/* (A comment after the ; is a statement too: the first runs, then it fails) */ ""}
  if (all[all.length - 1] === ";") all.pop();
  const tokens = all.filter((t) => !/^(?:--|\/\*)/.test(t));
  let i = 0;
  const is = (...words) => words.every((w, k) => __fold(tokens[i + k]) === w) && !!(i += words.length);
  const no = () => ({ why: 'it can\'t record "' + tokens.slice(0, 3).join(" ").slice(0, 60) + ' ..."' + (i && tokens[i] ? " with " + tokens[i].slice(0, 30) : "") });
  if (tokens.includes(";") || q.includes("\0")) return { why: "a db.exec has several statements" };
  if (/^(?:select|values|pragma)$/i.test(tokens[0])) {
    const ours = q.match(__OURS);
    if (ours) return { why: /^(?:sqlite|pragma)_/i.test(ours[0]) ? "it reads SQLite's own tables (SELECT name FROM pragma_table_info('orders') is fine: no rows, no such table)" : "it reads " + ours[0] };
    return !is("pragma") || (__READS.test(__fold(tokens[i])) && tokens[i + 1] === "(") ? { tables: [] } : no();
  }
  const kind = is("insert", "into") ? "insert" : is("update") ? "update" : is("delete", "from") ? "delete" : "";
  const t = kind && __undoTable(sql, undo, __ident(tokens[i]));
  if (!t) return no();
  if (t.why) return { why: t.why };
  i++;
  ${/* A value or condition, up to a , or ) of its own level or one of ends. own: the columns it may read */ ""}
  const expr = (own, ends) => {
    let depth = 0;
    const from = i;
    for (; i < tokens.length; i++) {
      const token = tokens[i], w = __fold(token), call = tokens[i + 1] === "(";
      if (!depth && (token === "," || token === ")" || ends.includes(w))) break;
      if (token === "(") depth++;
      else if (token === ")") depth--;
      else if (__PLAIN.test(token) || (__FUNCTIONS.test(w) && call) || (__WORDS.test(w) && (w !== "in" || call))) continue;
      else if (w === "as" && /^(?:text|integer|int|real|numeric|blob)$/i.test(tokens[i + 1])) i++;
      else {
        const of = tokens[i + 1] === "." ? __fold(__ident(token)) : "", name = of ? tokens[(i += 2)] : token;
        if ((of && of !== __fold(t.name) && of !== own.also) || !own.has(__fold(__ident(name))) || __NOT_COLUMN.test(__fold(name)) || tokens[i + 1] === "(") return false;
      }
    }
    return i > from && !depth;
  };
  const column = () => t.cols.find((c) => __fold(c) === __fold(__ident(tokens[i])));
  ${/* ( a, b ) as columns of the table, or ( value, value ) */ ""}
  const list = (item) => { if (!is("(")) return false; do { if (!item()) return false; } while (is(",")); return is(")"); };
  const sets = [];
  const set = (own) => { do { const c = column(); if (!c) return false; sets.push(c); i++; if (!is("=") || !expr(own, ["where"])) return false; } while (is(",")); return true; };
  const where = (own) => !is("where") || expr(own, []);
  let fine;
  if (kind === "insert") {
    const none = new Set(), names = () => list(() => !!column() && !!++i);
    let rows = 0;
    fine = (tokens[i] !== "(" || names()) && is("values");
    while (fine && (!rows || is(","))) { fine = list(() => expr(none, [])); rows++; }
    if (fine && is("on", "conflict")) {
      if (rows > 1) return { why: "ON CONFLICT is recorded for one row per statement" };
      const own = Object.assign(new Set(t.own), { also: "excluded" });
      fine = (tokens[i] !== "(" || names()) && is("do") && (is("nothing") || (is("update", "set") && set(own) && where(own)));
    }
  } else fine = (kind === "delete" || (is("set") && set(t.own))) && where(t.own);
  if (!fine || i < tokens.length) return no();
  const mark = kind === "delete" || sets.some((c) => t.unique.has(c)), tables = mark ? __undoReach(sql, undo, t) : [t];
  const odd = tables.find((x) => x.why);
  return odd ? { why: "it changes rows by a foreign key, and " + odd.why } : { tables, mark: mark && (kind !== "delete" || tables.length > 1) };
}
${/** The tables that the foreign keys of t change by themselves, t first */ ""}
function __undoReach(sql, undo, t) {
  undo.links = undo.links || __links(sql).filter((l) => l.acts);
  const out = [t];
  for (const x of out) for (const l of undo.links) if (l.parent === x.name && !out.some((y) => y.name === l.child)) out.push(__undoTable(sql, undo, l.child));
  return out;
}
${/** A table of the app, by its name; or null. why: its rows aren't recorded */ ""}
function __undoTable(sql, undo, name) {
  const o = name === null ? null : undo.objects.find((x) => x.type === "table" && __fold(x.name) === __fold(name));
  if (!o) return null;
  let t = undo.tables.find((x) => x.name === o.name);
  if (t) return t;
  t = Object.assign({ n: undo.tables.length, name: o.name, cols: __columns(sql, o.name), own: new Set(), unique: new Set(), why: "", key: __declaredKey(sql, o.name) }, __keyOf(sql, o.name));
  undo.tables.push(t);
  const is = __VTABLE.test(o.sql) || __shadows(sql).has(o.name) ? "is for full-text search"
    : undo.objects.some((x) => x.type === "trigger" && __fold(x.tbl_name) === __fold(o.name)) ? "has a trigger"
    : !t.rowid ? "is WITHOUT ROWID"
    : t.cols.length > __UNDO_COLS ? "has more than " + __UNDO_COLS + " columns"
    : (o.sql.match(/\b(?:conflict|last_insert_rowid|(?:total_)?changes)\b/i) || []).map((w) => "says " + w.toUpperCase())[0];
  if (is) { t.why = "the table " + __plain(o.name) + " " + is; return t; }
  for (const c of __columnsOf(sql, o.name)) t.own.add(__fold(c.name));
  for (const r of ["rowid", "_rowid_", "oid"]) t.own.add(r);
  if (t.alias) t.unique.add(t.alias);
  for (const i of sql.exec("PRAGMA index_list(" + __q(o.name) + ")").toArray()) if (Number(i.unique)) {
    const cols = sql.exec("PRAGMA index_xinfo(" + __q(i.name) + ")").toArray().filter((c) => Number(c.key)).map((c) => c.name);
    ${/* (Of an expression (null), a generated column or some rows: any column can matter) */ ""}
    for (const c of Number(i.partial) || cols.some((c) => !t.cols.includes(c)) ? t.cols : cols) t.unique.add(c);
  }
  return t;
}

// ---------- Recording ----------

${/** Before the script: the log; or copy the tables now when rows can't be
 *  recorded here. The state goes to __undoExec and __undoDone. */ ""}
function __undoStart(sql, b) {
  __pruneBackups(sql, b);
  const objects = __userObjects(sql);
  const undo = { b, mode: "full", objects, sequences: __sequences(sql), log: "${prefix}" + b.id + "_log", extra: 0, failed: null, full: null, points: [], tables: [], plans: new Map(), width: 1, size: 0 };
  try { undo.size = undo.checked = sql.databaseSize; } catch (e) {}
  const deferred = objects.find((o) => o.type === "table" && /\bdeferred\b/i.test(o.sql)), reads = objects.find((o) => o.type === "view" && __OURS.test(o.sql));
  ${/* (SQLite counts broken DEFERRED keys in another way next to a trigger) */ ""}
  const why = b.why || (deferred ? "the table " + __plain(deferred.name) + " has a DEFERRED foreign key" : reads ? "the view " + __plain(reads.name) + " reads SQLite's own tables" : b.rows && b.dbLimit && undo.size + 2 * b.rows.maxBytes > b.dbLimit ? "the database is almost full" : "");
  if (why || !b.rows) {
    undo.full = __backup(sql, b, { objs: objects, seq: undo.sequences, size: undo.size, why });
    undo.points = __backupState(sql);
    return undo;
  }
  undo.points = __backupState(sql);
  for (const o of objects) if (o.type === "table" && !__VTABLE.test(o.sql)) undo.width = Math.max(undo.width, Math.min(__UNDO_COLS, __columns(sql, o.name).length));
  sql.exec("CREATE TABLE " + __q(undo.log) + " (n INTEGER PRIMARY KEY, tbl, id, side, note, found, " + __slots(undo.width).join(", ") + ")");
  ${/* Row 0: where the log was before the statement that runs now */ ""}
  sql.exec("INSERT INTO " + __q(undo.log) + " (n, tbl, note) VALUES (0, -1, 0)");
  undo.mode = "rows";
  return undo;
}
${/** The triggers that log what the script does to one table */ ""}
function __undoWatch(sql, undo, t) {
  const log = __q(undo.log), on = (x, when, body) => sql.exec("CREATE TRIGGER " + __q(__UNDO_TRIGGER + t.n + x) + " " + when + " ON " + __q(t.name) + " BEGIN " + body + " END");
  const stop = (text) => "SELECT RAISE(ABORT, 'NO_BACKUP: " + text + "') WHERE ";
  const limit = stop("it changes more than " + undo.b.rows.maxRows + " rows") + "(SELECT MAX(n) FROM " + log + ") > " + undo.b.rows.maxRows + ";";
  const before = (note) => "INSERT INTO " + log + " (tbl, id, side, note, " + __slots(t.cols.length).join(", ") + ") VALUES (" + t.n + ", old." + t.rowid + ", 'before', " + note + t.cols.map((c) => ", old." + __q(c)).join("") + "); ";
  const none = "INSERT INTO " + log + " (tbl, id, side) SELECT " + t.n + ", new." + t.rowid + ", 'none'", moved = "new." + t.rowid + " IS NOT old." + t.rowid;
  ${/* Two rows of one statement: one may be in the other's way, so their order counts */ ""}
  const several = !t.unique.size ? "" : stop("it changes a key or unique value of several rows in one statement (change them one by one, by their key)")
    + "NOT " + __all([...t.unique].map((c) => __same("old." + __q(c), "new." + __q(c)))) + " AND (SELECT COUNT(*) FROM (SELECT 1 FROM " + log + " WHERE n > (SELECT note FROM " + log + " WHERE n = 0) AND tbl = " + t.n + " AND side = 'before' LIMIT 2)) > 1; ";
  on("i", "AFTER INSERT", none + "; " + limit);
  on("d", "BEFORE DELETE", before("'moved'") + limit);
  on("u", "BEFORE UPDATE", before("CASE WHEN " + moved + " THEN 'moved' END") + several + none + " WHERE " + moved + "; " + limit);
  t.watched = true;
}
function __unwatch(sql, undo) {
  for (const t of undo.tables) if (t.watched) for (const x of ["i", "u", "d"]) sql.exec("DROP TRIGGER IF EXISTS " + __q(__UNDO_TRIGGER + t.n + x));
}
function __lastLogged(sql, undo) { return Number(sql.exec("SELECT COALESCE(MAX(n), 0) AS n FROM " + __q(undo.log)).toArray()[0].n); }
${/** The script's db.exec while its changes are recorded */ ""}
function __undoExec(sql, undo, q, b) {
  if (undo.failed) throw undo.failed;
  if (undo.mode !== "rows") return sql.exec(q, ...b);
  const text = String(q), plan = undo.plans.get(text) || __undoPlan(sql, undo, text);
  if (plan.why) { __undoFull(sql, undo, plan.why); return sql.exec(q, ...b); }
  undo.plans.set(text, plan);
  const was = __undoCounts(sql);
  let cur;
  try {
    for (const t of plan.tables) if (!t.watched) __undoWatch(sql, undo, t);
    ${/* (The statement sets changes() itself) */ ""}
    if (plan.mark) sql.exec("UPDATE " + __q(undo.log) + " SET note = (SELECT MAX(n) FROM " + __q(undo.log) + ") WHERE n = 0");
    cur = sql.exec(q, ...b);
    if (plan.mark) undo.extra++;
  } catch (e) {
    ${/* By the recording (a limit; a level of triggers or a foreign key more
       than SQLite takes) or by the script: again without it, so that the
       script finds what SQLite says then. (SQLite counts what triggers wrote
       also when the statement is undone.) */ ""}
    undo.extra += __undoCounts(sql).total - was.total;
    const said = String((e && e.message) || e), ours = said.match(/NO_BACKUP: ([\s\S]*?)(?:: SQLITE_[\s\S]*)?$/);
    __undoFull(sql, undo, ours ? ours[1] : "a statement failed (" + said.split(": SQLITE_")[0].slice(0, 300) + ")", was);
    return sql.exec(q, ...b);
  }
  let size = 0;
  try { size = sql.databaseSize; } catch (e) {}
  if (size > undo.checked + 2 * undo.b.rows.maxBytes) {
    undo.checked = size;
    if (__undoBig(sql, undo)) __undoFull(sql, undo, __undoBig(sql, undo));
  }
  return cur;
}
function __undoCounts(sql) { return sql.exec("SELECT total_changes() AS total, changes() AS changes, CAST(last_insert_rowid() AS TEXT) AS id").toArray()[0]; }
${/** side: only those rows of the log */ ""}
function __undoBig(sql, undo, side) {
  const bytes = __dataBytes(sql, undo.log, __slots(undo.width), side && "SELECT * FROM " + __q(undo.log) + " WHERE side = '" + side + "'");
  return bytes > undo.b.rows.maxBytes ? "it changes more than " + __mb(undo.b.rows.maxBytes) + " of rows" : "";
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
    const from = (o) => {
      const t = undo.tables.find((x) => x.name === o.name && x.watched);
      return t ? "SELECT T." + t.rowid + ", " + t.cols.map((c) => "T." + __q(c)).join(", ") + " FROM " + __q(t.name) + " AS T WHERE T." + t.rowid + " NOT IN (SELECT id FROM " + log + " WHERE tbl = " + t.n + " AND side != 'child')"
        + " UNION ALL SELECT id, " + __slots(t.cols.length).join(", ") + " FROM " + log + " WHERE side = 'before' AND n IN (SELECT MIN(n) FROM " + log + " WHERE tbl = " + t.n + " GROUP BY id)" : null;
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
  __unwatch(sql, undo);
  let why;
  ${/* (The log still has the rows of before at each point of this) */ ""}
  try { why = __undoAfter(sql, undo) || __undoFamily(sql, undo); } catch (e) { why = "an undo can't record it (" + String((e && e.message) || e).split(": SQLITE_")[0] + ")"; }
  if (why) { __undoFull(sql, undo, why); return Object.assign({ kind: "full" }, undo.full); }
  const used = new Map(sql.exec("SELECT tbl, MAX(side != 'child') AS touched FROM " + __q(undo.log) + " GROUP BY tbl").toArray().map((r) => [Number(r.tbl), !!Number(r.touched)]));
  const tables = undo.tables.filter((t) => used.has(t.n)).map((t) => ({ n: t.n, name: t.name, cols: t.cols, rowid: t.rowid, alias: t.alias, key: t.key, parents: t.parents, touched: used.get(t.n) }));
  const point = [{ type: "undo", kind: "rows", copy: undo.log, tables, schema: __undoSchema(sql, tables) }, { type: "undo", copy: "${prefix}rows_only" }];
  sql.exec("INSERT INTO ${list} (id, created_at, objects, seq) VALUES (?, ?, ?, '[]')", undo.b.id, new Date(undo.b.now).toISOString(), JSON.stringify(point));
  const rows = Number(sql.exec("SELECT COUNT(*) AS n FROM (SELECT DISTINCT tbl, id FROM " + __q(undo.log) + " WHERE side != 'child')").toArray()[0].n);
  return { id: undo.b.id, kind: "rows", rows };
}
${/** Each row with an id the script touched, as it is now, next to what that id
 *  was before. Rows that ended as they were leave the log. Or why it is too
 *  much. */ ""}
function __undoAfter(sql, undo) {
  const log = __q(undo.log), watched = undo.tables.filter((t) => t.watched);
  sql.exec("DELETE FROM " + log + " WHERE n = 0");
  for (const t of watched) {
    const ids = "(SELECT id, MIN(n) AS first, MAX(note IS 'moved') AS moved FROM " + log + " WHERE tbl = " + t.n + " GROUP BY id)";
    __undoLog(sql, undo.log, t, "after", "CASE WHEN Ids.moved OR S.side = 'none' THEN 'other' END",
      " FROM " + ids + " AS Ids JOIN " + log + " AS S ON S.n = Ids.first JOIN " + __q(t.name) + " AS T ON T." + t.rowid + " = S.id");
  }
  if (__lastLogged(sql, undo) > 2 * undo.b.rows.maxRows) return "it changes more than " + undo.b.rows.maxRows + " rows";
  sql.exec("DELETE FROM " + log + " WHERE side IN ('before', 'none') AND n NOT IN (SELECT MIN(n) FROM " + log + " GROUP BY tbl, id)");
  for (const t of watched) {
    const same = __all(__slots(t.cols.length).map((c) => __same("New." + c, "Old." + c)));
    const pairs = " FROM " + log + " AS New JOIN " + log + " AS Old ON Old.tbl = New.tbl AND Old.id = New.id WHERE New.tbl = " + t.n + " AND New.side = 'after' AND Old.side = 'before' AND " + same;
    sql.exec("DELETE FROM " + log + " WHERE n IN (SELECT New.n" + pairs + " UNION ALL SELECT Old.n" + pairs + ")");
  }
  sql.exec("DELETE FROM " + log + " WHERE side = 'none'");
  return "";
}
${/** Rows of a table (T in `from`) into the log, as they are */ ""}
function __undoLog(sql, log, t, side, note, from) {
  sql.exec("INSERT INTO " + __q(log) + " (tbl, id, side, note, found, " + __slots(t.cols.length).join(", ") + ") SELECT " + [t.n, "T." + t.rowid, "'" + side + "'", note, "T." + t.rowid].concat(t.cols.map((c) => "T." + __q(c))).join(", ") + from);
}
${/** The relatives of the rows it changed: children it left alone (to know
 *  later which were saved since), and what its rows' parents were like */ ""}
function __undoFamily(sql, undo) {
  const log = __q(undo.log);
  const touched = new Set(sql.exec("SELECT DISTINCT tbl FROM " + log).toArray().map((r) => Number(r.tbl))), table = (name) => undo.tables.find((t) => t.name === name && touched.has(t.n));
  for (const link of __links(sql)) {
    const parent = table(link.parent);
    if (parent) {
      if (link.to.some((c) => !parent.cols.includes(c))) return "a foreign key refers to a column an undo can't record";
      const child = __undoTable(sql, undo, link.child), rows = __newChildren(link, parent, child, undo.log);
      if (child.rowid && child.cols.length <= __UNDO_COLS) __undoLog(sql, undo.log, child, "child", "NULL", rows);
      else if (sql.exec("SELECT 1" + rows + " LIMIT 1").toArray().length) return "the table " + __plain(child.name) + " has rows of a key it gave to another row";
    }
    const child = table(link.child);
    if (!child || link.from.some((c) => !child.cols.includes(c))) continue;
    ${/* No parent already: the row may come back without one */ ""}
    sql.exec("UPDATE " + log + " AS S SET note = COALESCE(note, '') || 'orphan " + link.id + ";' WHERE tbl = " + child.n + " AND side = 'before'"
      + " AND NOT EXISTS (SELECT 1 FROM " + __q(link.parent) + " AS P WHERE " + __isParent(link, child) + ")");
    const rowid = __keyOf(sql, link.parent).rowid;
    if (rowid) {
      const now = "SELECT MAX(" + rowid + ") AS id FROM " + __q(link.parent);
      const deleted = "SELECT MAX(id) FROM " + log + " WHERE side = 'before' AND tbl = " + (parent ? parent.n : -1);
      ${/* (As text: JS would round a big one) */ ""}
      link.highest = sql.exec("SELECT CAST(COALESCE(MAX(id), 0) AS TEXT) AS id FROM (" + now + " UNION ALL " + deleted + ")").toArray()[0].id;
    }
    (child.parents = child.parents || []).push(Object.assign(link, { rowid }));
  }
  return __undoBig(sql, undo, "before") || __undoBig(sql, undo, "after") || __undoBig(sql, undo, "child");
}
function __isParent(link, child) { return __all(link.to.map((c, i) => "P." + __q(c) + " = +S." + __slot(child, link.from[i]))); }
${/** The rows of child that belong to a row of parent the script added, or to a
 *  key it gave to another row, and that aren't as it left them */ ""}
function __newChildren(link, parent, child, log) {
  const ofParent = __all(link.to.map((c, i) => "P." + __q(c) + " = " + link.bare[i] + "T." + __q(link.from[i])));
  const sameKey = __all(link.to.map((c) => __same("New." + __slot(parent, c), "Old." + __slot(parent, c))));
  return " FROM " + __q(link.child) + " AS T JOIN " + __q(link.parent) + " AS P ON " + ofParent
    + " JOIN " + __q(log) + " AS New ON New.tbl = " + parent.n + " AND New.side = 'after' AND P." + parent.rowid + " = New.found"
    + " LEFT JOIN " + __q(log) + " AS Old ON Old.tbl = New.tbl AND Old.side = 'before' AND Old.id = New.id"
    + " WHERE (New.note IS 'other' OR NOT " + sameKey + ")" + (child && child.rowid ? " AND NOT " + __inLog(child, log, "'after', 'child'") : "");
}
${/** What an undo needs to find as the script left it: the SQL of each table it
 *  touched, and of every index, trigger and view on them */ ""}
function __undoSchema(sql, tables) {
  const names = tables.filter((t) => t.touched).map((t) => t.name.toLowerCase());
  const word = names.length ? new RegExp("(?:^|[^\\w$])(?:" + names.map((n) => n.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&")).join("|") + ")(?:[^\\w$]|$)", "i") : null;
  return __userObjects(sql).filter((o) => names.includes(String(o.tbl_name).toLowerCase()) || (/^(view|trigger)$/.test(o.type) && word && word.test(String(o.sql)))).map((o) => [o.type + " " + o.name, o.sql]);
}

// ---------- Undo ----------

${/** The restore point of a run recorded by row, or null (a full copy, or none) */ ""}
function __undoPoint(sql, id) {
  const row = __exists(sql, "${list}") ? sql.exec("SELECT * FROM ${list} WHERE id = ?", id).toArray()[0] : null;
  const objects = row ? JSON.parse(row.objects) : [];
  if (!objects[0] || objects[0].kind !== "rows") return null;
  if (!__exists(sql, objects[0].copy)) throw new Error("NO_RESTORE_POINT: a part of this restore point is missing.");
  return Object.assign({ id, objects, log: objects[0].copy }, objects[0]);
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
    for (const t of touched) sql.exec("DELETE FROM " + __q(t.name) + " AS T WHERE " + __inLog(t, point.log, "'after'"));
    for (const t of touched) __undoPutBack(sql, point.log, t);
    for (const t of touched) __undoCheckParents(sql, point, t);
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
  const was = new Map(point.schema), now = new Map(__undoSchema(sql, point.tables));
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
  const find = (how) => sql.exec("UPDATE " + __q(log) + " AS S SET found = (SELECT T." + t.rowid + " FROM " + __q(t.name) + " AS T WHERE " + how + " AND " + __equal(t) + ")" + rows + " AND found IS NULL");
  find("T." + t.rowid + " = S.id");
  if (t.key && !t.alias) find(__byKey(t));
}
${/** Rule 2 */ ""}
function __undoCheckRows(sql, log, t) {
  const changed = __rowsText(sql, t, false, " FROM " + __q(log) + " AS S WHERE tbl = " + t.n + " AND side = 'after' AND found IS NULL");
  if (changed) throw __cant(changed + (__one(changed) ? " was" : " were") + " changed or deleted");
}
${/** Rule 5, for rows saved since */ ""}
function __undoCheckChildren(sql, point) {
  for (const link of __links(sql)) {
    const parent = point.tables.find((t) => t.touched && t.name === link.parent), child = point.tables.find((t) => t.name === link.child);
    if (!parent) continue;
    const named = child || Object.assign({ key: __declaredKey(sql, link.child), name: link.child }, __keyOf(sql, link.child));
    const rows = __rowsText(sql, named, true, __newChildren(link, parent, child, point.log));
    if (rows) throw __cant(rows + (__one(rows) ? " was saved, and belongs" : " were saved, and belong") + " to a row of " + __plain(parent.name) + " that the script added or gave its key");
  }
}
${/** Rule 3: the rows as before the script, each with its old rowid if that is
 *  free (a table with a key of its own doesn't need it) */ ""}
function __undoPutBack(sql, log, t) {
  const cols = t.cols, rowid = !t.alias;
  const rows = " FROM " + __q(log) + " AS S WHERE tbl = " + t.n + " AND side = 'before'";
  if (rowid) sql.exec("UPDATE " + __q(log) + " AS S SET found = CASE WHEN EXISTS (SELECT 1 FROM " + __q(t.name) + " AS T WHERE T." + t.rowid + " = S.id) THEN NULL ELSE id END WHERE tbl = " + t.n + " AND side = 'before'");
  ${/* (Those without a rowid last: they get a free one) */ ""}
  const put = "INSERT INTO " + __q(t.name) + " (" + (rowid ? [t.rowid] : []).concat(cols.map(__q)).join(", ") + ") SELECT " + (rowid ? ["found"] : []).concat(cols.map((c) => __slot(t, c))).join(", ") + rows;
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
  const here = key ? __byKey(t) : "T." + t.rowid + " = S.id";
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
  const side = (values, differs) => {
    if (!Array.isArray(values)) return values;
    const out = {};
    t.cols.forEach((c, i) => { if (!row.changed || row.changed[i] || (row.since && row.since[i])) out[c] = show(values[i], differs ? !!differs[i] : undefined, most); });
    return out;
  };
  const untouched = row.since && !row.since.some(Boolean);
  return {
    table: t.name, key: Object.fromEntries(row.key.map(([c, v]) => [c, show(v, undefined, 2000)])),
    before: side(row.before, row.changed), after: side(row.after, null), now: untouched ? "as after" : side(row.now, row.since)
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
