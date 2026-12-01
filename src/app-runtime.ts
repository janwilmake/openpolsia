// Code that OpenPolsia adds to worker apps at load time (see runWorker in
// apps.ts). Everything here runs inside the app's own sandbox, not in the
// company DO:
//
// - wrapperSource(): the module in front of an App class. It reports the
//   database size, turns requests away when the database is full, and
//   answers the internal read-only query of queryAppDb.
// - plainWrapperSource(): the module in front of every other worker app
//   (export default { fetch }).
// - Both capture the app's console lines and uncaught exceptions (see
//   LOG_CAPTURE_JS and app-logs.ts) and hand them to the company DO with the
//   response, in LOG_HEADER / EXC_HEADER.
// - Both answer the internal "scheduled" operation (SCHEDULED_JS): a run of
//   the app's scheduled handler for one of its crons (app-crons.ts).
// - runtimeModuleSource(): "./__openpolsia.js", a helper module an app may
//   import: serveFiles(request) serves the app's own files (as a static app
//   would), handleSignup(request, sql) saves a sign-up form in the app's
//   signups table. SIGNUP_WORKER_TEMPLATE is the standard index.js that
//   uses both (the "add a sign-up form" recipe the AI gets).
//
// Requests from visitors never carry x-openpolsia-* headers: visitorRequest
// (app-serve.ts) removes them at the edge and in the company DO, so only the
// company DO can send an internal operation.

/** Bump when the wrapper or the runtime module changes (part of the loader id). */
export const RUNTIME_VERSION = "r6";

export const WRAPPER_MODULE = "__openpolsia_main.js";
export const RUNTIME_MODULE = "__openpolsia.js";
export const DB_BYTES_HEADER = "x-openpolsia-db-bytes";
/** Internal operation header (request from the DO to the app). */
export const OP_HEADER = "x-openpolsia-op";
/** Response header with the app's console lines since its last response
 *  (JSON, URI-encoded; see app-logs.ts). Set by the wrapper only. */
export const LOG_HEADER = "x-openpolsia-log";
/** Response header of the wrapper's 500 when the app threw: the error with
 *  its stack (URI-encoded). The DO turns it back into the error. */
export const EXC_HEADER = "x-openpolsia-exception";
/** Response header an app sets when it stored a new sign-up (see handleSignup). */
export const SIGNUP_HEADER = "x-openpolsia-signup";

export const QUERY_MAX_ROWS = 200;
export const QUERY_MAX_BYTES = 64 * 1024;

/** The signups table that handleSignup writes (and the dashboard reads). */
export const SIGNUPS_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS signups (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, message TEXT, fields TEXT NOT NULL DEFAULT '{}', page TEXT, ref TEXT, created_at TEXT NOT NULL)";

/** The SQL with every string literal and quoted name replaced by a
 *  placeholder (so words inside them don't count), or null when a quote is
 *  never closed. */
function stripQuoted(sql: string): string | null {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const close = ch === "'" ? "'" : ch === '"' ? '"' : ch === "`" ? "`" : ch === "[" ? "]" : null;
    if (!close) {
      out += ch;
      continue;
    }
    let j = i + 1;
    for (;;) {
      if (j >= sql.length) return null;
      if (sql[j] === close) {
        // '' inside a string is an escaped quote
        if (close !== "]" && sql[j + 1] === close) {
          j += 2;
          continue;
        }
        break;
      }
      j++;
    }
    out += close === "'" ? " '' " : " q ";
    i = j;
  }
  return out;
}

const WRITE_WORDS = /\b(insert|update|delete|replace|upsert|drop|alter|create|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release)\b(\s*\()?/gi;

/** Why a query isn't a single read-only SELECT, or null when it is. Checked
 *  on the SQL outside string literals and quoted names (so LIKE '%update%'
 *  and a column "created" pass); replace(...) is the function, not REPLACE
 *  INTO. Checked in the DO before sending; the wrapper also rolls every
 *  query back. */
export function readOnlyQueryError(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return "Give a SQL query, e.g. SELECT * FROM signups LIMIT 20.";
  if (raw.length > 4000) return "The query is too long (at most 4000 characters).";
  const sql = stripQuoted(raw.trim());
  if (sql === null) return "A quote in the query is never closed.";
  const body = sql.trim().replace(/;\s*$/, "");
  // Comments could hide a second statement from the checks below
  if (/--|\/\*/.test(body)) return "Remove the comments from the query.";
  if (body.includes(";")) return "Only one statement is allowed (no ';' inside the query).";
  if (!/^\(*\s*(select|with)\b/i.test(body)) return "Only SELECT queries are allowed (or WITH ... SELECT).";
  for (const m of body.matchAll(WRITE_WORDS)) {
    if (m[1].toLowerCase() === "replace" && m[2]) continue;
    return `Only reading is allowed: "${m[1]}" isn't (the query runs read-only).`;
  }
  return null;
}

/** Log capture inside the app's sandbox (part of both wrappers). console.*
 *  is patched once per sandbox: each line (arguments stringified safely,
 *  cut to 2,000 characters) waits in memory (at most 200 lines / 64 K
 *  characters; older ones are dropped and counted) until the next response,
 *  which carries up to ~16 KB of them in LOG_HEADER. Lines logged after a
 *  response (waitUntil, streaming) or by a request running at the same time
 *  go with the next response of this sandbox: the same app and environment.
 *  Nothing here can change what the app answers: every step is guarded, and
 *  a failure only loses log lines. */
export const LOG_CAPTURE_JS = `const __LOG = { line: 2000, lines: 200, chars: 64000, header: 16000 };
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

/** Internal operation: run the app's scheduled handler for one cron
 *  (app-crons.ts, CompanyApps.runCron in apps.ts). */
export const SCHEDULED_OP = "scheduled";
const NO_SCHEDULED_HANDLER = "This app has crons but no scheduled handler: export default { async scheduled(event, env, ctx) { ... } }, or a method async scheduled(event) { ... } in class App.";

/** The scheduled operation inside the app's sandbox (both wrappers): the
 *  body {name, cron, scheduledTime} becomes the event ({name,
 *  scheduledTime, cron, type, noRetry()}); `call` runs the app's handler
 *  (null: there is none) and gets a waitUntil: work handed to a plain
 *  app's ctx.waitUntil is awaited as part of the run (within its time
 *  limit; a rejection fails the run). Answers {ok} or {ok: false, error},
 *  with the console lines of the run; a throw is logged as an exception,
 *  like a request's. */
const SCHEDULED_JS = `async function __scheduled(request, call) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const event = { type: "scheduled", name: String(body.name || ""), cron: String(body.cron || ""), scheduledTime: Number(body.scheduledTime) || Date.now(), noRetry: function () {} };
  let out;
  if (typeof call !== "function") out = { ok: false, error: ${JSON.stringify(NO_SCHEDULED_HANDLER)}, noHandler: true };
  else {
    const pending = [];
    const waitUntil = function (p) { pending.push(Promise.resolve(p)); };
    try {
      await call(event, waitUntil);
      while (pending.length) {
        for (const r of await Promise.allSettled(pending.splice(0))) if (r.status === "rejected") throw r.reason;
      }
      out = { ok: true };
    } catch (e) {
      let text = "Error";
      try { text = __str(e); } catch (x) {}
      if (text.length > 4000) text = text.slice(0, 4000) + "... (" + text.length + " characters)";
      try { __push("exception", text); } catch (x) {}
      out = { ok: false, error: __wf(text).slice(0, 3000) };
    }
  }
  return __attachLogs(new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } }));
}
`;

/** Internal operations of app scripts (OP_HEADER values; see apps.ts
 *  runScript and app-scripts.ts). */
export const SCRIPT_OP = "script";
export const RESTORE_OP = "restore";
/** Rows of a script's last statement sent back (SCRIPT_LIMITS.resultRows) */
const SCRIPT_RESULT_ROWS = 20;
/** Tables of restore points in an app's database: the list, and one copy
 *  per table and restore point (prefix + id + "_" + n). Apps leave them. */
export const BACKUP_LIST_TABLE = "_openpolsia_backups";
export const BACKUP_TABLE_PREFIX = "_openpolsia_backup_";

/**
 * App scripts inside the app's database facet (class App wrapper):
 *
 * - op "script", kind "sql": the statements (split in the DO) in one
 *   transactionSync; kind "js": the script module's default export
 *   (db, env), db being this.ctx.storage.sql, in one storage.transaction.
 *   An error rolls everything back. Rows changed = total_changes() after
 *   minus before. The last statement's first rows come back (at most 20).
 * - With `backup` (production runs), first a restore point, in the same
 *   transaction: older ones are dropped (keep the newest keep-1, none older
 *   than maxAgeMs), the user data is measured (bytes of every stored
 *   column, no copy) and refused over maxBytes or when the copy would take
 *   the database past dbLimit ("NO_BACKUP: ..."; nothing ran), then every
 *   user table's stored columns are copied (CREATE TABLE AS SELECT, columns
 *   from PRAGMA table_xinfo without generated ones) and the schema
 *   (sqlite_master sql of tables, indexes, views, triggers), the columns,
 *   row counts and sqlite_sequence are listed in _openpolsia_backups.
 * - After the script, still in its transaction, every restore point must
 *   be as it was before the script (same copies, same row counts), else the
 *   run fails and rolls back.
 * - op "restore": in one transactionSync, the user tables, views and
 *   triggers of now are dropped and the listed ones recreated from the
 *   restore point's schema and copies, with explicit column lists
 *   (foreign keys deferred).
 * User objects: everything in sqlite_master except sqlite_*, _cf_* (the
 *   runtime's own, e.g. _cf_KV) and _openpolsia_* (the restore points).
 */
const SCRIPT_OPS_JS = `function __q(name) { return '"' + String(name).replace(/"/g, '""') + '"'; }
function __userObjects(sql) {
  return sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' AND substr(name, 1, 12) != '_openpolsia_' AND substr(tbl_name, 1, 12) != '_openpolsia_' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid").toArray();
}
function __exists(sql, name) {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
}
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
/** The stored columns of a table (generated columns left out: they can't
 *  be inserted and are computed again). */
function __columns(sql, table) {
  try {
    return sql.exec("PRAGMA table_xinfo(" + __q(table) + ")").toArray().filter((c) => !(Number(c.hidden) >= 2)).map((c) => String(c.name));
  } catch (e) {
    return sql.exec("SELECT * FROM " + __q(table) + " LIMIT 0").columnNames || [];
  }
}
function __dataBytes(sql, table, cols) {
  if (!cols.length) return 0;
  const sum = cols.map((c) => "COALESCE(length(CAST(" + __q(c) + " AS BLOB)), 0)").join(" + ");
  const r = sql.exec("SELECT COALESCE(SUM(" + sum + "), 0) AS b, COUNT(*) AS n FROM " + __q(table)).toArray()[0];
  return Number(r.b) + Number(r.n) * 16;
}
function __count(sql, table) {
  return Number(sql.exec("SELECT COUNT(*) AS n FROM " + __q(table)).toArray()[0].n);
}
function __backup(sql, b) {
  sql.exec("CREATE TABLE IF NOT EXISTS ${BACKUP_LIST_TABLE} (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, objects TEXT NOT NULL, seq TEXT NOT NULL)");
  const old = sql.exec("SELECT id, objects, created_at FROM ${BACKUP_LIST_TABLE} ORDER BY created_at DESC").toArray();
  old.forEach((row, i) => { if (i >= b.keep - 1 || Date.parse(row.created_at) < b.now - b.maxAgeMs) __dropBackup(sql, row); });
  const objs = __userObjects(sql);
  if (objs.some((o) => /^\\s*CREATE\\s+VIRTUAL\\s+TABLE/i.test(o.sql))) throw new Error("NO_BACKUP: this database has a virtual table (full-text search), which a restore point can't hold.");
  let bytes = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    o.cols = __columns(sql, o.name);
    bytes += __dataBytes(sql, o.name, o.cols);
  }
  if (bytes > b.maxBytes) throw new Error("NO_BACKUP: the data is about " + __mb(bytes) + "; restore points are made up to " + __mb(b.maxBytes) + ".");
  let size = 0;
  try { size = sql.databaseSize; } catch (e) {}
  if (b.dbLimit && size + bytes > b.dbLimit) throw new Error("NO_BACKUP: the database is " + __mb(size) + "; a restore point of " + __mb(bytes) + " would take it past its limit of " + __mb(b.dbLimit) + ".");
  let i = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    o.copy = "${BACKUP_TABLE_PREFIX}" + b.id + "_" + i++;
    const cols = o.cols.map(__q).join(", ");
    sql.exec("CREATE TABLE " + __q(o.copy) + " AS SELECT " + (cols || "*") + " FROM " + __q(o.name));
    o.rows = __count(sql, o.copy);
  }
  let seq = [];
  try { if (__exists(sql, "sqlite_sequence")) seq = sql.exec("SELECT name, seq FROM sqlite_sequence").toArray(); } catch (e) {}
  sql.exec("INSERT INTO ${BACKUP_LIST_TABLE} (id, created_at, objects, seq) VALUES (?, ?, ?, ?)", b.id, new Date(b.now).toISOString(), JSON.stringify(objs), JSON.stringify(seq));
  return { id: b.id, tables: i, bytes };
}
/** The restore points as they are now: each copy and its row count. */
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
/** After a script, in its transaction: the restore points are unchanged
 *  (else it throws, and the whole run rolls back). */
function __checkBackups(sql, before) {
  const now = __backupState(sql);
  if (now.length !== before.length || now.some((x, i) => x !== before[i])) {
    throw new Error("The script changed or removed restore points (_openpolsia_* tables). Leave them alone; nothing was changed.");
  }
}
function __restore(sql, id) {
  const row = __exists(sql, "${BACKUP_LIST_TABLE}") ? sql.exec("SELECT * FROM ${BACKUP_LIST_TABLE} WHERE id = ?", id).toArray()[0] : null;
  if (!row) throw new Error("NO_RESTORE_POINT: this restore point doesn't exist anymore (a newer script run or its age replaced it).");
  const objs = JSON.parse(row.objects);
  for (const o of objs) if (o.copy && !__exists(sql, o.copy)) throw new Error("NO_RESTORE_POINT: a part of this restore point is missing.");
  try { sql.exec("PRAGMA defer_foreign_keys = ON"); } catch (e) {}
  const now = __userObjects(sql);
  for (const o of now) if (o.type === "trigger") sql.exec("DROP TRIGGER IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "view") sql.exec("DROP VIEW IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "table") sql.exec("DROP TABLE IF EXISTS " + __q(o.name));
  let rows = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    sql.exec(o.sql);
    const cols = (o.cols || []).map(__q).join(", ");
    sql.exec(cols ? "INSERT INTO " + __q(o.name) + " (" + cols + ") SELECT " + cols + " FROM " + __q(o.copy) : "INSERT INTO " + __q(o.name) + " SELECT * FROM " + __q(o.copy));
    rows += __count(sql, o.name);
  }
  for (const o of objs) if (o.type !== "table") sql.exec(o.sql);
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
async function __scriptOp(ctx, env, op, request) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const sql = ctx.storage.sql;
  const out = { ok: false, rowsChanged: 0 };
  try {
    if (op === "${RESTORE_OP}") {
      out.restored = ctx.storage.transactionSync(() => __restore(sql, String(body.backup || "")));
      out.ok = true;
    } else if (body.kind === "sql") {
      const statements = Array.isArray(body.statements) ? body.statements.map(String) : [];
      ctx.storage.transactionSync(() => {
        if (body.backup) out.backup = __backup(sql, body.backup);
        const points = __backupState(sql);
        const before = __changes(sql);
        let written = 0;
        statements.forEach((s, i) => {
          const cur = sql.exec(s);
          if (i === statements.length - 1) __lastRows(cur, out);
          else cur.toArray();
          written += Number(cur.rowsWritten) || 0;
        });
        const after = __changes(sql);
        __checkBackups(sql, points);
        out.rowsChanged = before === null || after === null ? written : after - before;
        out.statements = statements.length;
      });
      out.ok = true;
    } else if (body.kind === "js") {
      const fn = __script && __script.default;
      if (typeof fn !== "function") throw new Error("The script must export a function: export default async function (db, env) { ... }");
      if (typeof ctx.storage.transaction !== "function") throw new Error("Transactions aren't available for this database.");
      await ctx.storage.transaction(async () => {
        if (body.backup) out.backup = __backup(sql, body.backup);
        const points = __backupState(sql);
        const before = __changes(sql);
        const value = await fn(sql, env);
        const after = __changes(sql);
        __checkBackups(sql, points);
        out.rowsChanged = before === null || after === null ? 0 : after - before;
        if (value !== undefined) {
          let text = __str(value);
          if (text.length > 4000) text = text.slice(0, 4000) + "...";
          out.value = text;
        }
      });
      out.ok = true;
    } else throw new Error("Unknown script kind.");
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
  return json(out);
}
`;

/** Moving an app database (app-db-move.ts): the operations OpenPolsia
 *  sends a database facet to copy it out of the company DO into its
 *  AppHost. Internal only (OP_HEADER; visitors' requests never carry it). */
export const EXPORT_OP = "export";
export const IMPORT_OP = "import";
export const COUNTS_OP = "counts";

/**
 * Inside the facet (class App wrapper):
 * - "export" {}: the database's objects (sqlite_master: tables, indexes,
 *   views, triggers; not sqlite_* or the runtime's _cf_* tables; restore
 *   points included), each table's stored columns and row count,
 *   sqlite_sequence, and how many keys the key-value API holds.
 *   {table, offset}: up to ~256 KB of that table's rows from offset (blobs
 *   as {"$b64"}), and the next offset or null. {kv: true, after}: up to 128
 *   key-value pairs after a key (values tagged so they survive JSON).
 * - "import" {phase: "begin", objects}: everything here is deleted, then the
 *   tables are created. {phase: "rows", table, columns, rows}, {phase:
 *   "kv", entries}, {phase: "end", objects, seq}: indexes, views and
 *   triggers last, then sqlite_sequence.
 * - "counts": row counts per table and the number of keys (to verify a copy).
 */
const MOVE_OPS_JS = `function __objects(sql) {
  return sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid").toArray();
}
function __b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return btoa(s);
}
function __unb64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
function __encCell(v) {
  if (v instanceof ArrayBuffer) return { $b64: __b64(v) };
  if (ArrayBuffer.isView(v)) return { $b64: __b64(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) };
  return v;
}
function __decCell(v) {
  return v && typeof v === "object" && typeof v.$b64 === "string" ? __unb64(v.$b64) : v;
}
function __encValue(v) {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : { $n: String(v) };
  if (v === undefined) return { $u: 1 };
  if (typeof v === "bigint") return { $big: v.toString() };
  if (v instanceof Date) return { $d: v.toISOString() };
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return __encCell(v);
  if (Array.isArray(v)) return v.map(__encValue);
  if (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = __encValue(v[k]);
    return { $o: o };
  }
  throw new Error("MOVE: a stored value of this kind can't be moved (" + (v && v.constructor && v.constructor.name) + ").");
}
function __decValue(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(__decValue);
  if ("$b64" in v) return __unb64(v.$b64);
  if ("$n" in v) return Number(v.$n);
  if ("$u" in v) return undefined;
  if ("$big" in v) return BigInt(v.$big);
  if ("$d" in v) return new Date(v.$d);
  if ("$o" in v) { const o = {}; for (const k of Object.keys(v.$o)) o[k] = __decValue(v.$o[k]); return o; }
  return v;
}
async function __kvCount(storage) {
  if (typeof storage.list !== "function") return 0;
  let n = 0, after;
  for (;;) {
    const page = await storage.list(after === undefined ? { limit: 1000 } : { startAfter: after, limit: 1000 });
    if (!page.size) return n;
    n += page.size;
    for (const k of page.keys()) after = k;
  }
}
function __counts(sql) {
  const out = {};
  for (const o of __objects(sql)) if (o.type === "table" && !/^\\s*CREATE\\s+VIRTUAL/i.test(o.sql)) out[o.name] = __count(sql, o.name);
  return out;
}
async function __moveOp(ctx, op, request) {
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const sql = ctx.storage.sql;
  try {
    if (op === "${COUNTS_OP}") return json({ counts: __counts(sql), kv: await __kvCount(ctx.storage) });
    if (op === "${EXPORT_OP}") {
      if (body.kv) {
        const page = await ctx.storage.list(body.after === undefined || body.after === null ? { limit: 128 } : { startAfter: String(body.after), limit: 128 });
        const entries = [];
        let last = null;
        for (const [k, v] of page) { entries.push([k, __encValue(v)]); last = k; }
        return json({ entries, next: page.size === 128 ? last : null });
      }
      if (typeof body.table === "string") {
        const cols = __columns(sql, body.table);
        const offset = Math.max(0, Number(body.offset) || 0);
        const cur = sql.exec("SELECT " + (cols.length ? cols.map(__q).join(", ") : "*") + " FROM " + __q(body.table) + " LIMIT 1000 OFFSET " + offset);
        const rows = [];
        let bytes = 0, more = false;
        for (const row of cur) {
          const r = cols.map((c) => __encCell(row[c]));
          bytes += JSON.stringify(r).length;
          rows.push(r);
          if (bytes > 262144) { more = true; break; }
        }
        if (rows.length === 1000) more = true;
        return json({ columns: cols, rows, next: more ? offset + rows.length : null });
      }
      const objects = __objects(sql);
      for (const o of objects) if (/^\\s*CREATE\\s+VIRTUAL/i.test(o.sql)) throw new Error("MOVE: this database has a virtual table (full-text search), which can't be copied.");
      let seq = [];
      try { if (__exists(sql, "sqlite_sequence")) seq = sql.exec("SELECT name, seq FROM sqlite_sequence").toArray(); } catch (e) {}
      let size = 0;
      try { size = sql.databaseSize; } catch (e) {}
      return json({ objects, counts: __counts(sql), seq, kv: await __kvCount(ctx.storage), bytes: size });
    }
    if (op === "${IMPORT_OP}") {
      if (body.phase === "begin") {
        if (typeof ctx.storage.deleteAll === "function") await ctx.storage.deleteAll();
        for (const o of __objects(sql).reverse()) {
          const kind = o.type === "table" ? "TABLE" : o.type === "index" ? "INDEX" : o.type === "view" ? "VIEW" : "TRIGGER";
          try { sql.exec("DROP " + kind + " IF EXISTS " + __q(o.name)); } catch (e) {}
        }
        for (const o of body.objects || []) if (o.type === "table") sql.exec(o.sql);
        return json({ ok: true });
      }
      if (body.phase === "rows") {
        const cols = (body.columns || []).map(String);
        if (!cols.length || !Array.isArray(body.rows) || !body.rows.length) return json({ ok: true, rows: 0 });
        const q = "INSERT INTO " + __q(body.table) + " (" + cols.map(__q).join(", ") + ") VALUES (" + cols.map(() => "?").join(", ") + ")";
        ctx.storage.transactionSync(() => { for (const r of body.rows) sql.exec(q, ...r.map(__decCell)); });
        return json({ ok: true, rows: body.rows.length });
      }
      if (body.phase === "kv") {
        const entries = {};
        for (const [k, v] of body.entries || []) entries[k] = __decValue(v);
        if (Object.keys(entries).length) await ctx.storage.put(entries);
        return json({ ok: true });
      }
      if (body.phase === "end") {
        for (const o of body.objects || []) if (o.type !== "table") sql.exec(o.sql);
        try {
          if (__exists(sql, "sqlite_sequence")) {
            sql.exec("DELETE FROM sqlite_sequence");
            for (const s of body.seq || []) sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", s.name, s.seq);
          }
        } catch (e) {}
        return json({ ok: true, counts: __counts(sql), kv: await __kvCount(ctx.storage) });
      }
    }
    throw new Error("Unknown move operation.");
  } catch (e) {
    return json({ error: String((e && e.message) || e).slice(0, 1000) }, 500);
  }
}
`;

/** The header with which an AppHost tells its facet which object it is (its
 *  name; the class is known): for alarms, set before the name is known,
 *  and the next request's identity. */
export const OBJECT_HEADER = "x-openpolsia-object";
/** The header with which env.OBJECTS' stub says which object a fetch is for
 *  (AppObjects.fetch, app-host.ts); never reaches the object. */
export const OBJECT_TARGET_HEADER = "x-openpolsia-object-target";

/** Method names an app's object can't be called by through env.OBJECTS
 *  (runtime handlers, OpenPolsia's own). */
const RESERVED_METHODS = ["fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError", "constructor", "then"];

/**
 * The app's Durable Objects inside its sandbox (both wrappers):
 * - env.OBJECTS.<Class>.get(name) (also getByName, idFromName gives the
 *   name back) is a stub: fetch(request) and any other method, which is
 *   called by RPC; both go through env.__OBJECTS (AppObjects, app-host.ts)
 *   to the object's AppHost. env.__OBJECTS itself is taken out of env.
 * - Every exported Durable Object class is wrapped (__wrapObject): size
 *   guard, internal operations, logs, and alarms: a facet can't set alarms
 *   of its own ("Facets currently cannot set alarms"), so ctx.storage
 *   setAlarm/getAlarm/deleteAlarm go to the object's AppHost, which sets
 *   its own and, when it fires, calls __openpolsiaAlarm (alarm() itself
 *   can't be called by RPC). An alarm set before the object knows its name
 *   (in the constructor) waits for its first request.
 */
const OBJECTS_JS = `const __CLASSES = __CLASS_LIST__;
const __RESERVED = ${JSON.stringify(RESERVED_METHODS)};
const __envs = new WeakMap();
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
    ns[cls] = Object.freeze({ idFromName: (n) => String(n), get: stubOf, getByName: stubOf });
  }
  return Object.freeze(ns);
}
function __envOf(env) {
  if (!env || typeof env !== "object" || !env.__OBJECTS) return env;
  let out = __envs.get(env);
  if (!out) {
    out = Object.assign({}, env);
    delete out.__OBJECTS;
    out.OBJECTS = __objectsOf(env.__OBJECTS);
    __envs.set(env, out);
  }
  return out;
}
function __patchAlarms(ctx, env, self) {
  // The runtime's DurableObject wants the real ctx (a Proxy fails its
  // check), so its storage's alarm methods are replaced in place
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
  const put = (k, f) => {
    try { s[k] = f; } catch (e) {}
    if (s[k] !== f) { try { Object.defineProperty(s, k, { value: f, configurable: true, writable: true }); } catch (e) {} }
  };
  put("setAlarm", (time) => alarm("set", time));
  put("getAlarm", () => alarm("get"));
  put("deleteAlarm", () => alarm("delete"));
}
function __sizeOf(ctx) {
  try { return ctx.storage.sql.databaseSize; } catch (e) { return -1; }
}
function __wrapObject(Base, cls) {
  if (typeof Base !== "function") return Base;
  return class extends Base {
    constructor(ctx, env) {
      const self = { cls, name: null, pending: null, env };
      __patchAlarms(ctx, env, self);
      super(ctx, __envOf(env));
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
      if (request.headers.has("${OBJECT_HEADER}")) {
        const h = new Headers(request.headers);
        h.delete("${OBJECT_HEADER}");
        request = new Request(request, { headers: h });
      }
      let size = __sizeOf(this.ctx);
      const op = request.headers.get("${OP_HEADER}");
      if (op === "query") {
        const res = await readOnlyQuery(this.ctx, request);
        res.headers.set("${DB_BYTES_HEADER}", String(size));
        return res;
      }
      // Moving the database to its AppHost (copy out, copy in, verify)
      if (op === "${EXPORT_OP}" || op === "${IMPORT_OP}" || op === "${COUNTS_OP}") return __moveOp(this.ctx, op, request);
      // App scripts and restores (runAppScript, restoreAppDb): also when the
      // database is full, so data can be deleted
      if (op === "${SCRIPT_OP}" || op === "${RESTORE_OP}") {
        const res = await __scriptOp(this.ctx, this.env, op, request);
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
        return res;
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
      return __attachLogs(out);
    }
    /** A method called through env.OBJECTS: its value, or its error as
     *  text, with the console lines so far and the database size. */
    async __openpolsiaCall(method, args, name) {
      this.__openpolsiaIdentify(name);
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
        return { error: __wf(text).slice(0, 3000), logs: __takeLogs(), bytes: __sizeOf(this.ctx) };
      }
    }
    /** The AppHost's alarm, for this object's alarm(info). A full database
     *  pauses it (no retry); an error is returned (the AppHost throws, so
     *  Cloudflare retries). */
    async __openpolsiaAlarm(info, name) {
      this.__openpolsiaIdentify(name);
      if (__sizeOf(this.ctx) > LIMIT) return { ok: true, paused: "full", logs: __takeLogs() };
      if (typeof this.alarm !== "function") return { ok: true, none: true, logs: __takeLogs() };
      try {
        await this.alarm(info || { retryCount: 0, isRetry: false });
        return { ok: true, logs: __takeLogs(), bytes: __sizeOf(this.ctx) };
      } catch (e) {
        let text = "Error";
        try { text = __str(e); } catch (x) {}
        try { __push("exception", "alarm: " + text.slice(0, 4000)); } catch (x) {}
        return { ok: false, error: __wf(text).slice(0, 3000), logs: __takeLogs() };
      }
    }
  };
}
`;

/** The default export of a worker without class App (export default {
 *  fetch }, or a WorkerEntrypoint class): the same fetch, with its console
 *  lines and exceptions captured, and env.OBJECTS. */
const PLAIN_MAIN_JS = `const target = user.default;
let Main;
if (typeof target === "function") {
  Main = class extends target {
    constructor(ctx, env) { super(ctx, __envOf(env)); }
    async fetch(request) {
      if (request.headers.get("${OP_HEADER}") === "${SCHEDULED_OP}") return __scheduled(request, typeof this.scheduled === "function" ? (event) => this.scheduled(event) : null);
      let res;
      try { res = await super.fetch(request); } catch (e) { return __crash(e); }
      return __withLogs(res);
    }
  };
} else {
  Main = {
    async fetch(request, env, ctx) {
      const e = __envOf(env);
      if (request.headers.get("${OP_HEADER}") === "${SCHEDULED_OP}") return __scheduled(request, target && typeof target.scheduled === "function" ? (event, waitUntil) => target.scheduled(event, e, { waitUntil, passThroughOnException() {}, props: ctx && ctx.props }) : null);
      let res;
      try {
        if (!target || typeof target.fetch !== "function") throw new Error("index.js has no fetch handler: export default { async fetch(request) { ... } }");
        res = await target.fetch(request, e, ctx);
      } catch (err) { return __crash(err); }
      return __withLogs(res);
    }
  };
}
export default Main;
`;

/** The classes a worker app's index.js exports (class X, export { X, Y as
 *  Z }): each may be a Durable Object class (env.OBJECTS.X, an AppHost
 *  each). A static look at the code; a name that isn't a class at run time
 *  is left alone. */
export function exportedClasses(indexJs: string): string[] {
  const out = new Set<string>();
  for (const m of indexJs.matchAll(/\bexport\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) out.add(m[1]);
  for (const m of indexJs.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)/g)) {
    for (const part of m[1].split(",")) {
      const p = part.trim().split(/\s+as\s+/);
      const name = (p[1] || p[0] || "").trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && name !== "default") out.add(name);
    }
  }
  return [...out].filter((n) => n !== "default").sort();
}

/**
 * The module in front of every worker app (WRAPPER_MODULE). It runs in the
 * app's own sandbox, so the size check is a cost guard, not a security
 * wall; the query rollback keeps queryAppDb read-only whatever the SQL
 * does. Console lines and exceptions are captured (LOG_CAPTURE_JS).
 * `classes`: the Durable Object classes it exports (env.OBJECTS), each
 * wrapped; `appClass`: requests go to class App (no default export of its
 * own); else the default export is the app's fetch handler.
 */
export function wrapperSource(o: { soft: number; hard: number; classes: string[]; appClass: boolean; scriptPath?: string }): string {
  const classes = o.classes.filter((c) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c) && c !== "default" && c !== "Main");
  return `import * as user from "./index.js";
${o.scriptPath ? `import * as __script from ${JSON.stringify("./" + o.scriptPath)};` : "const __script = null;"}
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
${OBJECTS_JS.replace("__CLASS_LIST__", JSON.stringify(classes))}
${o.appClass ? "" : PLAIN_MAIN_JS}
${classes.map((c) => `export const ${c} = __wrapObject(user.${c}, ${JSON.stringify(c)});`).join("\n")}
`;
}

const IMAGE_RE = /\.(jpe?g|png|webp)$/i;

/** A .js file that is server code (it uses import or export), not a
 *  browser script: serveFiles never serves it. */
export function isServerModule(path: string, content: string): boolean {
  if (path === "index.js") return true;
  return /\.m?js$/i.test(path) && /^\s*(import|export)\b/m.test(content);
}

/** An app's settings for OpenPolsia (which secrets it gets, see apps.ts):
 *  read at deploy and run time, never served to visitors. */
export const APP_SETTINGS_FILE = "openpolsia.json";

/** A file that is never served as a file: the settings file. */
export const isPrivateFile = (path: string) => path === APP_SETTINGS_FILE;

/** Files serveFiles may serve: everything except server modules, the
 *  settings file and images (the DO serves an app's images itself, before
 *  the app runs). */
export function servableFiles(files: { path: string; content: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) if (!IMAGE_RE.test(f.path) && !isServerModule(f.path, f.content) && !isPrivateFile(f.path)) out[f.path] = f.content;
  return out;
}

/** "./__openpolsia.js" for one version of an app (its files are inlined). */
export function runtimeModuleSource(files: Record<string, string>): string {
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
 *  respected, one row per email address. Answers with a thank-you page (or
 *  JSON for a JSON request). */
export async function handleSignup(request, sql) {
  const isJson = (request.headers.get("content-type") || "").includes("application/json");
  const ref = request.headers.get("referer") || "";
  let back = "/", page_ = null, tag = null;
  try {
    const r = new URL(ref);
    if (r.host === new URL(request.url).host) { back = r.pathname + r.search; page_ = r.pathname; tag = r.searchParams.get("ref"); }
  } catch (e) {}
  const answer = (ok, text, status) => isJson ? new Response(JSON.stringify(ok ? { ok: true } : { error: text }), { status: status || (ok ? 200 : 400), headers: { "content-type": "application/json" } }) : page(status || (ok ? 200 : 400), ok ? "Thanks" : "Sign-up", text, back);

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
    if (/email/i.test(k) || HONEYPOTS.includes(k.toLowerCase()) || (name && /name/i.test(k)) || (message && /message|msg|comment/i.test(k))) continue;
    extra[k.slice(0, 50)] = String(fields[k]).slice(0, 500);
  }

  sql.exec("CREATE TABLE IF NOT EXISTS signup_limit (day TEXT NOT NULL, hash TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, hash))");
  const day = new Date().toISOString().slice(0, 10);
  const hash = await ipHash(sql, request.headers.get("cf-connecting-ip") || "", day);
  sql.exec("DELETE FROM signup_limit WHERE day < ?", day);
  sql.exec("INSERT INTO signup_limit (day, hash, n) VALUES (?, ?, 0) ON CONFLICT(day, hash) DO NOTHING", day, hash);
  const allowed = sql.exec("UPDATE signup_limit SET n = n + 1 WHERE day = ? AND hash = ? AND n < ? RETURNING n", day, hash, PER_IP_PER_DAY).toArray().length > 0;
  if (!allowed) return answer(false, "Too many sign-ups, please try again tomorrow.", 429);

  sql.exec(${JSON.stringify(SIGNUPS_TABLE_SQL)});
  const added = sql.exec(
    "INSERT INTO signups (email, name, message, fields, page, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING RETURNING id",
    email, name || null, message || null, JSON.stringify(extra), page_ ? page_.slice(0, 200) : null, tag && /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(tag) ? tag.toLowerCase() : null, new Date().toISOString()
  ).toArray().length > 0;
  const res = answer(true, "Thanks! You're on the list.");
  if (added) res.headers.set("${SIGNUP_HEADER}", "1");
  return res;
}
`;
}

/** The standard index.js for an app that collects sign-ups (the recipe in
 *  the AI's prompt). Its forms post to /signup. */
export const SIGNUP_WORKER_TEMPLATE = `import { DurableObject } from "cloudflare:workers";
import { serveFiles, isSignup, handleSignup } from "./__openpolsia.js";

// Serves the files of this folder as they are, and saves forms posted to
// /signup in the signups table of this app's own database.
export class App extends DurableObject {
  async fetch(request) {
    if (isSignup(request)) return handleSignup(request, this.ctx.storage.sql);
    return serveFiles(request);
  }
}
`;

/** A form with an email field (what a sign-up form looks like). */
const EMAIL_INPUT_RE = /<input\b[^>]*?(?:\btype\s*=\s*["']?email\b|\b(?:name|id|placeholder)\s*=\s*["'][^"']*email)[^>]*>/i;

/** Forms with an email field in an HTML page. */
export function signupFormCount(html: string): number {
  let n = 0;
  const re = /<form\b[^>]*>([\s\S]*?)(?:<\/form\s*>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) if (EMAIL_INPUT_RE.test(m[1])) n++;
  return n;
}

/** A small synchronous hash (FNV-1a, 64 bits as hex) for content that is
 *  hashed inside a storage transaction (no await there). */
export function syncHash(parts: string[]): string {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x01000193 | 0;
  for (const p of parts) {
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    }
    h1 = Math.imul(h1 ^ 0, 0x01000193);
    h2 = Math.imul(h2 ^ 0xff, 0x5bd1e995);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}
