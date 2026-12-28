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
//   the app's scheduled handler for one of its crons (app-crons.ts); and
//   the internal "email" operation (EMAIL_JS, since r40): one email for the
//   app's email handler (email/app-email.ts).
// - runtimeModuleSource(): "./__openpolsia.js", a helper module an app may
//   import: serveFiles(request) serves the app's own files (as a static app
//   would; since r41 asked again each time, with an ETag and a 304 from the
//   wrapper, file-tag.ts). A sign-up form's /signup is the app's own code (the signup-form
//   recipe, skills/start-my-business/signup-form.md); what it can't do
//   itself goes to AppGateway (LIST_API_HOST, newsletter.ts), since r39:
//   verifyHuman(request, token, email) checks OpenPolsia's Turnstile widget where
//   it is (our apps domains), subscribe(request, {email, consent, form,
//   ref}) asks for the company's newsletter: the double opt-in is
//   OpenPolsia's, never the app's. handleSignup(request, sql), the helper
//   before it, stays for apps that call it (the recipe: signup-template.ts). handleAuth(request, env) and
//   getUser(request, env) sign the app's users in (AUTH_HELPER_JS:
//   Google through the broker, email links; app-auth.ts).
//
// Requests from visitors never carry x-openpolsia-* headers: visitorRequest
// (app-serve.ts) removes them at the edge and in the company DO, so only the
// company DO can send an internal operation.

// ---------- Runtimes: the rules ----------
//
// An app version runs on the runtime it was deployed with (app_version.
// runtime; runtimes/index.ts), as a Worker keeps its compatibility_date. The
// runtime is what this file builds INTO the sandbox: wrapperSource and
// runtimeModuleSource with every *_JS string they inline. A platform deploy
// changes nothing inside a live app's sandbox; only a new deploy (or an
// upgrade, opadmin.sh runtime-upgrade) gets the current runtime. One
// exception, outside the app's code: its KV namespaces and D1 databases, in a
// sandbox of their own, may run as a later runtime that has the same classes
// (STORE_RUNTIME, app-stores.ts).
//
// Cut a new runtime (bump RUNTIME_VERSION, then `npm run runtime:freeze`,
// commit runtimes/rNN.js) for ANY change to the code that ends up in the
// sandbox, even a fix: a released runtime's file is never edited, and
// check:app-runtimes fails when this file builds something else than the
// frozen file of RUNTIME_VERSION. Production has the frozen files only, not
// this one, so its build stops then too (scripts/runtime-frozen.mjs). What
// the platform shares with this code is in runtime-api.ts. Changes outside the sandbox (the
// platform: app-serve.ts, app-host.ts, apps.ts, the env bindings) need no
// runtime, but they must keep working with EVERY runtime still in the
// registry. Breaking, so not allowed on the platform side while an older
// runtime is kept:
//   - removing or renaming an RPC method or argument an older wrapper calls
//     (AppHost, AppObjects, the company DO's internal ops, env.FILES and the
//     other bindings) or changing what it answers in a way the wrapper reads;
//   - changing a header, op name (OP_HEADER values), table name or JSON
//     shape that the wrapper sends or reads (LOG_HEADER, USAGE_HEADER, ...);
//   - removing or renaming a wrapperSource option (options are only added:
//     an older runtime ignores a new one).
// Adding a method, an option or an optional field is fine. When a platform
// change can't stay compatible, cut a runtime first and keep the old path
// until the old runtime is retired. check:app-runtimes runs the basic app
// suite on the oldest kept runtime against the current platform.
//
// Security: a runtime with a hole is put in INSECURE_RUNTIMES (runtimes/
// index.ts) next to the new runtime with the fix; its versions run on the
// current runtime from that deploy on (a log line per company as they move).
//
// Retire a runtime when no app's live or preview version runs on it any
// more (opadmin.sh runtime-upgrade moves an app after a check), then `npm
// run runtime:freeze -- --retire rNN`, and remove the platform code only it
// needed. The older versions kept for a rollback then run on the current
// runtime, unchecked (`scripts/opadmin.sh runtimes` counts them): moved in
// the table with one log line per company (settleRuntimes). Versions from
// before runtimes were recorded (NULL) run on the oldest kept one
// (BASELINE_RUNTIME). r18 to r43 were retired in December 2026 (r34 to r43
// without a check per app: every app runs on r44).

import type { AppConfig } from "./app-config";
import { isBase64Path } from "../files/image-types";

/** The runtime this file builds (the rules above): new deploys get it. Part
 *  of the loader id. */
export const RUNTIME_VERSION = "r46";

export * from "./runtime-api";
import {
  WRAPPER_MODULE,
  CACHES_MODULE,
  CACHE_BINDING,
  DB_BYTES_HEADER,
  IMPORT_MARK_TABLE,
  SERVED_MARK_TABLE,
  FTS5_TABLE,
  USAGE_HEADER,
  FILE_OPS_PER_REQUEST,
  ROWS_PER_SECOND,
  ROWS_REPORT_AT,
  OP_HEADER,
  LOG_HEADER,
  EXC_HEADER,
  TIMING_HEADER,
  SIGNUP_HEADER,
  QUERY_MAX_ROWS,
  QUERY_MAX_BYTES,
  SCHEDULED_OP,
  EMAIL_OP,
  SCRIPT_OP,
  RESTORE_OP,
  MOVE_EXPORT_OP,
  MOVE_IMPORT_OP,
  MOVE_COUNTS_OP,
  OBJECT_HEADER,
  OBJECT_TARGET_HEADER,
  OBJECT_MODE_HEADER,
  KV_CLASS,
  KV_LIMITS,
  D1_CLASS,
  QUEUE_CLASS,
  QUEUE_LIMITS,
  CALLER_HEADER
} from "./runtime-api";

/** The signups table that handleSignup writes (and the dashboard reads). */
export const SIGNUPS_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS signups (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, message TEXT, fields TEXT NOT NULL DEFAULT '{}', page TEXT, ref TEXT, created_at TEXT NOT NULL)";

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
/** serveFiles' own response for a visitor who has that file (runtime
 *  module): a 304, unless the app changed its ETag */
function __unchanged(res) {
  try {
    const tags = globalThis[Symbol.for("openpolsia.unchanged")];
    const tag = tags && tags.get(res);
    if (!tag || res.headers.get("etag") !== tag) return res;
    tags.delete(res);
    if (res.body) res.body.cancel().catch(() => {});
    return new Response(null, { status: 304, headers: res.headers });
  } catch (e) {
    return res;
  }
}
function __withLogs(res) {
  try {
    if (!(res instanceof Response) || res.webSocket || res.status === 101) return res;
    res = __unchanged(res);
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

const NO_SCHEDULED_HANDLER = "This app has crons but no scheduled handler: export default { async scheduled(event, env, ctx) { ... } }, or a method async scheduled(event) { ... } in class App.";

/** The scheduled operation inside the app's sandbox (both wrappers): the
 *  body {name, cron, scheduledTime, timeoutMs} becomes the event ({name,
 *  scheduledTime, cron, type, noRetry()}); `call` runs the app's handler
 *  (null: there is none) and gets a waitUntil: work handed to a plain
 *  app's ctx.waitUntil is awaited as part of the run (a rejection fails
 *  it). The run has until timeoutMs (the cron's runner sends it,
 *  app-cron-runner.ts; the handler with its waitUntil work): past it the
 *  answer is {ok: false, late: true} at once (a plain app's request then
 *  ends with it; a database object is stopped by the company DO). Answers
 *  {ok} or {ok: false, error}, with the console lines of the run; a throw
 *  is logged as an exception, like a request's. */
const SCHEDULED_JS = `function __cronDuration(ms) {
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
  let out;
  if (typeof call !== "function") out = { ok: false, error: ${JSON.stringify(NO_SCHEDULED_HANDLER)}, noHandler: true };
  else out = await __limited((waitUntil) => call(event, waitUntil), body.timeoutMs, "one cron run");
  return __attachLogs(new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } }));
}
/** A handler with its waitUntil work, at most ms long: {ok}, or {ok: false,
 *  error, late?}. An error is in the logs too. */
async function __limited(call, ms, what) {
  const limit = Number(ms) > 0 ? Number(ms) : 0;
  const pending = [];
  let error = null;
  let closed = false;
  const waitUntil = function (p) { if (!closed) pending.push(Promise.resolve(p)); };
  const work = (async () => {
    try {
      await call(waitUntil);
      while (pending.length) {
        for (const r of await Promise.allSettled(pending.splice(0))) if (r.status === "rejected") throw r.reason;
      }
    } catch (e) {
      error = e || new Error("The handler threw " + String(e) + ".");
    }
  })();
  const late = limit ? await __cronLate(work, limit) : (await work, false);
  closed = true;
  if (late) return { ok: false, late: true, error: "Stopped after " + __cronDuration(limit) + " (the limit of " + what + ")." };
  if (!error) return { ok: true };
  let text = "Error";
  try { text = __str(error); } catch (x) {}
  if (text.length > 4000) text = text.slice(0, 4000) + "... (" + text.length + " characters)";
  try { __push("exception", text); } catch (x) {}
  return { ok: false, error: __wf(text).slice(0, 3000) };
}
`;

const NO_EMAIL_HANDLER = "This app has no email handler: export default { async email(message, env, ctx) { ... } }, or a method async email(message) { ... } in class App.";
const NO_EMAIL_SEND = "isn't available here. To forward an address, set it to forward (setupEmail address, goesTo forward); to send or answer, use Resend's API with env.RESEND_KEY (\"email\": true in openpolsia.json).";

/** The email operation inside the app's sandbox (both wrappers; EMAIL_OP
 *  has its body): the app's email handler gets a message like Cloudflare
 *  Email Routing's (from, to, headers, raw, rawSize, setReject). `call` as
 *  for a cron's run. Answers {ok, rejected?} or {ok: false, error}: the
 *  platform keeps the email then. */
const EMAIL_JS = `async function __email(request, call) {
  let out, meta, all, at;
  try {
    all = new Uint8Array(await request.arrayBuffer());
    at = all.indexOf(10);
    meta = JSON.parse(new TextDecoder().decode(all.subarray(0, at)));
  } catch (e) { meta = null; }
  if (typeof call !== "function") out = { ok: false, error: ${JSON.stringify(NO_EMAIL_HANDLER)}, noHandler: true };
  else if (!meta) out = { ok: false, unread: true, error: "The email couldn't be read." };
  else if (meta.probe) out = { ok: true };
  else {
    const raw = all.subarray(at + 1);
    const headers = new Headers();
    for (const h of meta.headers || []) {
      try { headers.append(h[0], h[1]); } catch (e) {
        try { headers.append(h[0], String(h[1]).replace(/[^\\x20-\\x7e]/g, "?")); } catch (x) {}
      }
    }
    let rejected = null;
    const message = {
      from: String(meta.from || ""), to: String(meta.to || ""), headers, raw: new Response(raw).body, rawSize: raw.byteLength, canBeForwarded: false,
      setReject(reason) { rejected = reason === undefined ? "" : String(reason); },
      async forward() { throw new Error(${JSON.stringify("message.forward() " + NO_EMAIL_SEND)}); },
      async reply() { throw new Error(${JSON.stringify("message.reply() " + NO_EMAIL_SEND)}); }
    };
    out = await __limited((waitUntil) => call(message, waitUntil), meta.timeoutMs, "one email");
    if (out.ok && rejected !== null) out.rejected = __wf(rejected).slice(0, 1000);
  }
  return __attachLogs(new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } }));
}
`;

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
 *   A full-text table (fts5) is copied by its rows with their rowid (over
 *   external content: only the rows it indexes) and its settings, its
 *   shadow tables left out, its columns listed under fts with cols empty
 *   (a runtime before r36 then fails the restore instead of losing the
 *   rowids); any other virtual table, or a full-text table whose rows
 *   can't be told, refuses the restore point (__virtuals, "NO_BACKUP: ").
 * - After the script, still in its transaction, every restore point must
 *   be as it was before the script (same copies, same row counts), else the
 *   run fails and rolls back.
 * - op "restore": in one transactionSync, the user tables, views and
 *   triggers of now are dropped and the listed ones recreated from the
 *   restore point's schema and copies, with explicit column lists
 *   (foreign keys deferred). A full-text table is made again with its own
 *   statement, after the other tables, its settings set, and its rows
 *   (rowid kept) indexed again; virtual tables are dropped before the
 *   other tables.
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
/** Tables a virtual table keeps its data in (fts5's _data, _idx, ...):
 *  made and dropped with it, never written or dropped by themselves */
function __shadows(sql) {
  const out = new Set();
  try { for (const r of sql.exec("PRAGMA table_list").toArray()) if (r.type === "shadow") out.add(String(r.name)); } catch (e) {}
  return out;
}
const __VTABLE = /^\\s*CREATE\\s+VIRTUAL\\s+TABLE\\s/i;
/** A full-text table's statement (runtime-api.ts FTS5_TABLE) */
const __FTS5 = new RegExp(${JSON.stringify(FTS5_TABLE.source)}, "i");
/** An fts5 table's content option (content = ...), unquoted as fts5 does
 *  ('', "", \x60\x60 and [] are all empty: contentless); null when not given */
function __ftsContent(stmt) {
  const m = /[(,]\\s*content\\s*=\\s*('(?:[^']|'')*'|"(?:[^"]|"")*"|\\x60[^\\x60]*\\x60|\\[[^\\]]*\\]|[^\\s,)]*)/i.exec(String(stmt));
  if (!m) return null;
  const v = m[1];
  const q = v[0];
  if (q === "'" || q === '"') return v.slice(1, -1).split(q + q).join(q);
  if (q === "\\x60" || q === "[") return v.slice(1, -1);
  return v;
}
/** fts5's settings kept in <name>_config that a copy sets again (INSERT
 *  INTO t (t, rank) VALUES (key, value)); "version" is fts5's own */
const __FTS_CONFIG = new Set(["automerge", "crisismerge", "deletemerge", "pgsz", "rank", "secure-delete", "usermerge"]);
function __ftsConfig(sql, name) {
  try {
    return sql.exec("SELECT k, v FROM " + __q(name + "_config")).toArray().filter((r) => __FTS_CONFIG.has(String(r.k))).map((r) => [String(r.k), r.v]);
  } catch (e) { return []; }
}
/** fts5's settings set again on a table made by a copy (before its rows);
 *  only the known keys, numbers or short text */
function __ftsSetConfig(sql, name, config) {
  let n = 0;
  for (const kv of Array.isArray(config) ? config : []) {
    if (!Array.isArray(kv) || !__FTS_CONFIG.has(String(kv[0]))) continue;
    const v = kv[1];
    if (!(typeof v === "number" || (typeof v === "string" && v.length <= 1000))) continue;
    // A whole number as an integer (workerd binds a JS number as a real, which fts5 refuses here)
    n += Number(sql.exec("INSERT INTO " + __q(name) + " (" + __q(name) + ", rank) VALUES (?, " + (Number.isInteger(v) ? "CAST(? AS INTEGER)" : "?") + ")", String(kv[0]), v).rowsWritten) || 0;
  }
  return n;
}
/** The virtual tables among objs (a move's or a restore point's copy):
 *  full-text tables (fts5) are copied by their rows (rowid kept) and made
 *  again with their own statement, which indexes the rows again; their
 *  shadow tables (fts5's _data, _idx, _content, _docsize, _config) stay
 *  out, their settings (_config) go along. One with its text stored: every
 *  row. One over an external content table: only the rows it indexes (the
 *  rowids in its _docsize: an app may index some rows of the content table
 *  only), read through the content table, which is copied as a table. Any
 *  other module throws, and so does a full-text table whose rows can't be
 *  told: contentless (content = ''), over a view or a missing table, or
 *  external content with columnsize = 0 (no _docsize). The error starts
 *  with no. ext: table -> its _docsize; config: table -> its settings. */
function __virtuals(sql, objs, no) {
  const vts = objs.filter((o) => o.type === "table" && __VTABLE.test(String(o.sql)));
  const shadows = vts.length ? __shadows(sql) : new Set();
  const ext = new Map();
  const config = new Map();
  const again = " Drop it before, and fill it again afterwards from where its text comes from.";
  for (const v of vts) {
    const name = JSON.stringify(String(v.name)).slice(0, 80);
    if (!__FTS5.test(String(v.sql))) {
      const m = /\\bUSING\\s+([A-Za-z0-9_]+)/i.exec(String(v.sql));
      throw new Error(no + "the virtual table " + name + " (" + (m ? m[1].toLowerCase() : "unknown module") + ") can't be copied: only full-text tables (fts5) can.");
    }
    if (!__exists(sql, v.name + "_content")) {
      const c = __ftsContent(v.sql);
      if (c === null || c === "") throw new Error(no + "the full-text table " + name + " is contentless (content = ''): its text isn't stored, so it can't be copied." + again);
      const t = sql.exec("SELECT type, name FROM sqlite_master WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')", c).toArray()[0];
      if (!t) throw new Error(no + "the full-text table " + name + " indexes the table " + JSON.stringify(c).slice(0, 80) + " (content = ...), which doesn't exist: it can't be copied." + again);
      if (t.type !== "table") throw new Error(no + "the full-text table " + name + " indexes the view " + JSON.stringify(c).slice(0, 80) + " (content = ...): its rows can't be copied from a view. Point it at a table, or drop it before and fill it again afterwards.");
      if (!__exists(sql, v.name + "_docsize")) throw new Error(no + "the full-text table " + name + " indexes the table " + JSON.stringify(c).slice(0, 80) + " with columnsize = 0: which of its rows it indexes isn't stored, so it can't be copied." + again);
      ext.set(v.name, v.name + "_docsize");
    }
    const cf = __ftsConfig(sql, v.name);
    if (cf.length) config.set(v.name, cf);
    for (const x of ["_data", "_idx", "_content", "_docsize", "_config"]) shadows.add(v.name + x);
  }
  return { names: new Set(vts.map((v) => v.name)), shadows, ext, config };
}
/** A SELECT of a table's rows for a copy: rowid as _openpolsia_rid (when
 *  rid), then cols; an external content full-text table only the rows its
 *  _docsize lists (docsize), by them. where: on the rowid ("> ?"). */
function __rowsSelect(table, cols, rid, docsize, where) {
  if (docsize) return "SELECT d.id AS _openpolsia_rid" + cols.map((c) => ", f." + __q(c) + " AS " + __q(c)).join("") + " FROM " + __q(docsize) + " AS d CROSS JOIN " + __q(table) + " AS f WHERE f.rowid = d.id" + (where ? " AND d.id " + where : "") + " ORDER BY d.id";
  return "SELECT " + (rid ? "rowid AS _openpolsia_rid" + (cols.length ? ", " : "") : "") + (cols.map(__q).join(", ") || (rid ? "" : "*")) + " FROM " + __q(table) + (where ? " WHERE rowid " + where : "") + (rid ? " ORDER BY rowid" : "");
}
/** objs without the shadow tables, the full-text tables after the other
 *  tables (an external content table is filled before its index) */
function __withoutShadows(objs, vt) {
  const own = objs.filter((o) => !vt.shadows.has(o.name) && !vt.shadows.has(o.tbl_name));
  const isVt = (o) => o.type === "table" && vt.names.has(o.name);
  return own.filter((o) => o.type === "table" && !isVt(o)).concat(own.filter(isVt), own.filter((o) => o.type !== "table"));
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
 *  be inserted and are computed again; a virtual table's hidden ones too). */
function __columns(sql, table) {
  try {
    return sql.exec("PRAGMA table_xinfo(" + __q(table) + ")").toArray().filter((c) => !(Number(c.hidden) >= 1)).map((c) => String(c.name));
  } catch (e) {
    return sql.exec("SELECT * FROM " + __q(table) + " LIMIT 0").columnNames || [];
  }
}
/** The columns with numbers that lead an index, to be asked through it (WHERE
 *  the column IS NOT NULL: a covering index, partial or not). A number's
 *  value is read for its size, and one stored after a large value only by
 *  reading all of that first: KV's expiration, after the value. */
function __numbersIndexed(sql, table) {
  const types = new Map(sql.exec("PRAGMA table_xinfo(" + __q(table) + ")").toArray().map((c) => [String(c.name), String(c.type || "")]));
  const out = new Set();
  for (const x of sql.exec("PRAGMA index_list(" + __q(table) + ")").toArray()) {
    const first = sql.exec("PRAGMA index_info(" + __q(x.name) + ")").toArray()[0];
    if (types.has(String(first?.name)) && !/CHAR|CLOB|TEXT|BLOB/i.test(types.get(String(first.name)))) out.add(String(first.name));
  }
  return out;
}
function __dataBytes(sql, table, cols) {
  if (!cols.length) return 0;
  // octet_length is length(CAST(x AS BLOB)) without reading the value: a
  // large one's size is in its row's header. (The cast read all of a store in
  // one request: at 1 GB more than the CPU time it may have)
  // A sum per 20 columns: SQLite refuses an expression nested over 100 deep
  // here, and every + is a level
  const indexed = __numbersIndexed(sql, table);
  const rest = cols.filter((c) => !indexed.has(c));
  const sums = ["COUNT(*) AS n"];
  for (let i = 0; i < rest.length; i += 20) sums.push("COALESCE(SUM(" + rest.slice(i, i + 20).map((c) => "COALESCE(octet_length(" + __q(c) + "), 0)").join(" + ") + "), 0) AS b" + i);
  const r = sql.exec("SELECT " + sums.join(", ") + " FROM " + __q(table)).toArray()[0];
  let bytes = Number(r.n) * 16;
  for (const k in r) if (k !== "n") bytes += Number(r[k]);
  for (const c of cols) if (indexed.has(c)) bytes += Number(sql.exec("SELECT COALESCE(SUM(octet_length(" + __q(c) + ")), 0) AS b FROM " + __q(table) + " WHERE " + __q(c) + " IS NOT NULL").toArray()[0].b);
  return bytes;
}
function __count(sql, table) {
  return Number(sql.exec("SELECT COUNT(*) AS n FROM " + __q(table)).toArray()[0].n);
}
function __backup(sql, b) {
  sql.exec("CREATE TABLE IF NOT EXISTS ${BACKUP_LIST_TABLE} (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, objects TEXT NOT NULL, seq TEXT NOT NULL)");
  const old = sql.exec("SELECT id, objects, created_at FROM ${BACKUP_LIST_TABLE} ORDER BY created_at DESC").toArray();
  old.forEach((row, i) => { if (i >= b.keep - 1 || Date.parse(row.created_at) < b.now - b.maxAgeMs) __dropBackup(sql, row); });
  const all = __userObjects(sql);
  const vt = __virtuals(sql, all, "NO_BACKUP: ");
  const objs = __withoutShadows(all, vt);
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
    if (vt.names.has(o.name)) {
      // A full-text table: its rowid too (what its rows are found by), an
      // external content one only the rows it indexes, its settings. Its
      // columns under fts, cols empty: a runtime before r36 (a rollback)
      // restores with INSERT ... SELECT *, which the extra rowid column
      // refuses, so it fails and changes nothing instead of losing rowids
      o.fts = o.cols;
      o.cols = [];
      if (vt.config.has(o.name)) o.config = vt.config.get(o.name);
      sql.exec("CREATE TABLE " + __q(o.copy) + " AS " + __rowsSelect(o.name, o.fts, true, vt.ext.get(o.name), null));
    } else {
      const cols = o.cols.map(__q).join(", ");
      sql.exec("CREATE TABLE " + __q(o.copy) + " AS SELECT " + (cols || "*") + " FROM " + __q(o.name));
    }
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
  // A virtual table first: its shadow tables go with it (never by themselves)
  const sh = __shadows(sql);
  for (const o of now) if (o.type === "trigger") sql.exec("DROP TRIGGER IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "view") sql.exec("DROP VIEW IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "table" && __VTABLE.test(String(o.sql))) sql.exec("DROP TABLE IF EXISTS " + __q(o.name));
  for (const o of now) if (o.type === "table" && !sh.has(o.name) && !__VTABLE.test(String(o.sql))) sql.exec("DROP TABLE IF EXISTS " + __q(o.name));
  let rows = 0;
  for (const o of objs) {
    if (o.type !== "table") continue;
    sql.exec(o.sql);
    if (Array.isArray(o.fts)) {
      // A full-text table: its settings, then its rows (rowid kept) indexed again
      __ftsSetConfig(sql, o.name, o.config);
      const cols = o.fts.map(__q).join(", ");
      sql.exec("INSERT INTO " + __q(o.name) + " (rowid" + (cols ? ", " + cols : "") + ") SELECT _openpolsia_rid" + (cols ? ", " + cols : "") + " FROM " + __q(o.copy));
      rows += __count(sql, o.copy);
      continue;
    }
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
function __markScriptWrite(sql) {
  try { if (__exists(sql, "${IMPORT_MARK_TABLE}")) sql.exec("UPDATE ${IMPORT_MARK_TABLE} SET dirty = 1 WHERE id = 1"); } catch (e) {}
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
    // An imported object changed by a script or a restore: a new import
    // asks for replace (do-import.ts)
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
  return json(out);
}
`;

/**
 * A move's copy of one object (class App or any other Durable Object class,
 * also a KV namespace's), in pages:
 *
 * - export, no cursor: the schema (user objects of sqlite_master, as for
 *   restore points; restore points themselves stay behind), each table's
 *   stored columns, rows and bytes, sqlite_sequence, and the first cursor.
 *   Then the rows, table by table (by rowid, or by OFFSET for a WITHOUT
 *   ROWID table: the object is frozen, nothing changes in between; a whole
 *   number over 2^53 as text, {$i}), then
 *   the key-value API's keys (storage.list), each value in a tagged form
 *   that keeps what structured clone keeps (Date, Map, Set, bytes, BigInt,
 *   undefined). A value that can't be kept that way (a class instance, a
 *   cycle) refuses the move: "NO_MOVE: ...". BLOBs as base64. A full-text
 *   table (fts5) is exported by its rows like a table, after the others
 *   (over external content: only the rows it indexes, by its _docsize),
 *   its shadow tables left out, its settings (config) in the schema; the
 *   import makes it with its own statement (__createOne), sets the
 *   settings, and the rows index it again, as an import from Cloudflare
 *   does (do-import.ts). Any other virtual table, or a full-text table
 *   whose rows can't be told, refuses the move, naming it (__virtuals).
 * - import "begin": the new object is emptied (what its constructor made
 *   on start: tables, keys); "tables": the source's tables made; "rows":
 *   one page inserted in one transaction (rowid kept); "kv": keys put;
 *   "finish": indexes, views and triggers made (after the rows, so no
 *   trigger fires for them), sqlite_sequence set, and the counts.
 * - counts: each table's rows, bytes and a sum over its whole numbers of
 *   2^53 and more (ints), and the number of keys; "finish" also says when a
 *   full-text index hasn't each row once (index: "broken").
 * Writes use the unguarded storage (__rawCtx), as app scripts do.
 */
const MOVE_OPS_JS = `const __MOVE_ROWS = 500;
/** Whether a copy has to mind the size of what it loads: a row or a value
 *  can be 2 MB and the object has 128 MB, so 500 rows of a large database
 *  can stop it. Up to 16 MB fits whole: 32 MB in memory, where text can take
 *  two bytes a character. */
function __big(sql) {
  try { return !(sql.databaseSize <= 16777216); } catch (e) { return true; }
}
/** How many rows or keys to load at once: most, or in a big database one,
 *  then as many as fit in room by the average so far (n rows, bytes), and
 *  never over 8 (again at most 32 MB in memory). */
function __atOnce(sql, most, room, n, bytes) {
  if (!__big(sql)) return most;
  return n ? Math.max(1, Math.min(8, Math.floor((room * n) / bytes) || 1)) : 1;
}
/** A move's SELECT of a table's rows (__rowsSelect is the restore points'): its rowid as _openpolsia_rid (rid:
 *  the name it goes by there, __ridName; none: in the table's own order),
 *  then cols; an external content full-text table only the rows its
 *  _docsize lists (docsize), by them. where: on the rowid. exact: each
 *  whole number as text, all else as NULL (__exactInts). */
function __moveSelect(table, cols, rid, docsize, where, exact) {
  const cell = (x) => (exact ? "CASE typeof(" + x + ") WHEN 'integer' THEN CAST(" + x + " AS TEXT) END" : x);
  if (docsize) return "SELECT " + cell("d.id") + " AS _openpolsia_rid" + cols.map((c) => ", " + cell("f." + __q(c)) + " AS " + __q(c)).join("") + " FROM " + __q(docsize) + " AS d CROSS JOIN " + __q(table) + " AS f WHERE f.rowid = d.id" + (where ? " AND d.id " + where : "") + " ORDER BY d.id";
  const list = (rid ? [cell(rid) + " AS _openpolsia_rid"] : []).concat(cols.map((c) => cell(__q(c)) + (exact ? " AS " + __q(c) : "")));
  return "SELECT " + (list.join(", ") || "*") + " FROM " + __q(table) + (rid ? (where ? " WHERE " + rid + " " + where : "") + " ORDER BY " + rid : " NOT INDEXED");
}
/** The name a table's rowid goes by: a column of the app's own may be called
 *  rowid (or _rowid_, or oid), and the name is that column's then. All
 *  three taken: null (nothing can ask for its rowid, the app neither). */
function __ridName(sql, table) {
  const cols = new Set(sql.exec("PRAGMA table_xinfo(" + __q(table) + ")").toArray().map((c) => String(c.name).toLowerCase()));
  return ["rowid", "_rowid_", "oid"].find((n) => !cols.has(n)) || null;
}
/** Whole numbers over 2^53 come out of SQLite rounded (JavaScript's numbers)
 *  and the size of what was copied stays the same. So they travel as text,
 *  {$i: "..."}, and go in with a CAST. unsafe: a number that may be one
 *  (2^53 itself: what 2^53 + 1 is rounded to). */
function __unsafe(v) { return typeof v === "number" && (v >= 9007199254740992 || v <= -9007199254740992); }
/** Those of the rows just read (list), as they are: the same read again,
 *  only of the columns that have one. A real number stays as it was read. */
function __exactInts(list, cols, rid, again) {
  const big = cols.filter((c) => list.some((r) => __unsafe(r[c])));
  if (!big.length && !(rid && list.some((r) => __unsafe(r._openpolsia_rid)))) return;
  const exact = again(big);
  if (exact.length !== list.length) throw new Error("NO_MOVE: the same rows, read twice, differ.");
  list.forEach((r, i) => {
    if (rid && __unsafe(r._openpolsia_rid)) r._openpolsia_rid = exact[i]._openpolsia_rid;
    for (const c of big) if (__unsafe(r[c]) && exact[i][c] !== null) r[c] = { $i: exact[i][c] };
  });
}
/** The same for a table without rowids, which is read by OFFSET (each read
 *  passes the rows before it, so not a few at a time): by their lengths. */
function __offsetFit(sql, t, at, room) {
  if (!__big(sql)) return __MOVE_ROWS;
  // A sum per 20 columns, as __dataBytes: every + is a level, at most 100 deep
  const sums = [];
  for (let i = 0; i < t.cols.length; i += 20) sums.push(t.cols.slice(i, i + 20).map((c) => "COALESCE(octet_length(" + __q(c) + "), 0)").join(" + ") + " AS b" + i);
  let n = 0, bytes = 0;
  for (const r of sql.exec("SELECT " + sums.join(", ") + " FROM " + __q(t.name) + " NOT INDEXED LIMIT " + __MOVE_ROWS + " OFFSET " + at).toArray()) {
    for (const k in r) bytes += Number(r[k]);
    if (n && bytes > room) return n;
    n++;
  }
  return __MOVE_ROWS;
}
function __b64e(buf) { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); }
function __b64d(s) { const b = atob(String(s)); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function __cellOut(v) { return v instanceof ArrayBuffer ? { $b: __b64e(v) } : ArrayBuffer.isView(v) ? { $b: __b64e(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v; }
function __isInt(v) { return !!v && typeof v === "object" && typeof v.$i === "string"; }
function __cellIn(v) { return __isInt(v) ? v.$i : v && typeof v === "object" && typeof v.$b === "string" ? __b64d(v.$b).buffer : v; }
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
  if (virtual && !__FTS5.test(String(stmt))) throw new Error("NO_MOVE: " + what + " is a virtual table: only full-text tables (fts5) are made.");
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
      // (list loads the values too)
      const limit = __big(storage.sql) ? 8 : 1000;
      const page = await storage.list(after === undefined ? { limit } : { startAfter: after, limit });
      if (!page.size) break;
      n += page.size;
      for (const k of page.keys()) after = k;
      if (page.size < limit) break;
    }
    return n;
  })();
}
/** A table's rows, and one number over its whole numbers and rowids of 2^53
 *  and more, for the check of a copy: a rounded one has the same size, so
 *  rows and bytes don't show it. (Squares: what is rounded up doesn't make
 *  up for what is rounded down.) Only what can have one is asked: not a
 *  column that stores text or real numbers by its type, nor the rowids when
 *  the first and the last are small. */
function __intSum(sql, o, cols) {
  const types = new Map(sql.exec("PRAGMA table_xinfo(" + __q(o.name) + ")").toArray().map((c) => [String(c.name), String(c.type || "")]));
  const all = cols.filter((c) => /INT/i.test(types.get(c)) || !/CHAR|CLOB|TEXT|REAL|FLOA|DOUB/i.test(types.get(c))).map(__q);
  const rid = __hasRowid(o) ? __ridName(sql, o.name) : null;
  const end = (way) => sql.exec("SELECT " + rid + " AS r FROM " + __q(o.name) + " ORDER BY " + rid + way + " LIMIT 1").toArray().some((r) => __unsafe(r.r));
  if (rid && (end("") || end(" DESC"))) all.unshift(rid);
  // (typeof first: it doesn't read the value, a comparison reads all of a blob)
  const large = (x) => "(typeof(" + x + ") = 'integer' AND " + x + " NOT BETWEEN -9007199254740991 AND 9007199254740991)";
  let ints = 0;
  // (Per 20 columns: an expression is at most 100 deep. The rows that have
  // one are found first: that costs far less than a sum over every row. A
  // column with an index by itself, first: __numbersIndexed)
  const indexed = new Set([...__numbersIndexed(sql, o.name)].map(__q));
  const own = all.filter((x) => indexed.has(x)), rest = all.filter((x) => !indexed.has(x));
  const groups = own.map((x) => [x]);
  for (let i = 0; i < rest.length; i += 20) groups.push(rest.slice(i, i + 20));
  for (const some of groups) {
    const sum = some.map((x) => "CASE WHEN " + large(x) + " THEN (" + x + " % 1000003) * (" + x + " % 1000003) % 1000003 ELSE 0 END").join(" + ");
    ints += Number(sql.exec("SELECT COALESCE(SUM(" + sum + "), 0) AS s FROM " + __q(o.name) + " WHERE " + (indexed.has(some[0]) ? some[0] + " IS NOT NULL AND " : "") + some.map(large).join(" OR ")).toArray()[0].s);
  }
  return { rows: __count(sql, o.name), ints };
}
/** The _docsize of a full-text table over external content (the rowids it
 *  has indexed), or null: any other table */
function __extDocsize(sql, name) {
  const t = sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray()[0];
  return t && __VTABLE.test(String(t.sql)) && __FTS5.test(String(t.sql)) && !__exists(sql, name + "_content") && __exists(sql, name + "_docsize") ? name + "_docsize" : null;
}
/** Whether a full-text table's index has each of its rows once: fts5 counts
 *  the rows it was given (the first number of its _data's record 1), and
 *  _docsize has one per rowid. A row indexed twice shows nowhere else but in
 *  its integrity-check, which reads the whole index, and fails on a table
 *  that indexes only some rows of its content table. */
function __indexedOnce(sql, name) {
  if (!__exists(sql, name + "_docsize")) return true;
  const r = sql.exec("SELECT block FROM " + __q(name + "_data") + " WHERE id = 1").toArray()[0];
  let n = 0;
  if (r) for (const b of new Uint8Array(r.block)) { n = n * 128 + (b & 127); if (b < 128) break; }
  return n === __count(sql, name + "_docsize");
}
function __tableCounts(sql) {
  const out = {};
  const sh = __shadows(sql);
  for (const o of __userObjects(sql)) {
    if (o.type !== "table" || sh.has(o.name)) continue;
    const cols = __columns(sql, o.name);
    out[o.name] = { ...__intSum(sql, o, cols), bytes: __dataBytes(sql, o.name, cols) };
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
        // Full-text tables (fts5) by their rows, after the other tables;
        // their shadow tables stay out (__virtuals)
        const all = __userObjects(sql);
        const vt = __virtuals(sql, all, "NO_MOVE: ");
        const objs = __withoutShadows(all, vt);
        const ordered = __tableOrder(sql, objs.filter((o) => o.type === "table"));
        const tables = ordered.filter((o) => !vt.names.has(o.name)).concat(ordered.filter((o) => vt.names.has(o.name))).map((o) => {
          const cols = __columns(sql, o.name);
          const t = { name: o.name, sql: o.sql, cols, rowid: __hasRowid(o) && !!__ridName(sql, o.name), rows: __count(sql, o.name), bytes: __dataBytes(sql, o.name, cols) };
          // A full-text table's settings (set again by the tables phase) and,
          // over external content, the _docsize that lists the rows it indexes
          if (vt.config.has(o.name)) t.config = vt.config.get(o.name);
          if (vt.ext.has(o.name)) t.ext = vt.ext.get(o.name);
          return t;
        });
        let seq = [];
        try { if (__exists(sql, "sqlite_sequence")) seq = sql.exec("SELECT name, CASE WHEN typeof(seq) = 'integer' AND seq > 9007199254740991 THEN CAST(seq AS TEXT) ELSE seq END AS seq FROM sqlite_sequence").toArray(); } catch (e) {}
        out.schema = { tables, others: objs.filter((o) => o.type !== "table").map((o) => ({ type: o.type, name: o.name, sql: o.sql })), seq };
        out.cursor = { t: 0, after: null, kv: null, phase: tables.length ? "rows" : "kv", tables: tables.map((t) => ({ name: t.name, cols: t.cols, rowid: t.rowid, ...(t.ext ? { ext: t.ext } : {}) })) };
        for (const t of tables) delete t.ext;
        return json(out);
      }
      let bytes = 0;
      // What this phase has in the page so far, for __atOnce
      let n = 0, from = 0;
      const rids = new Map();
      out.rows = [];
      out.kv = [];
      while (cur.phase !== "done" && bytes < maxBytes) {
        if (cur.phase === "rows") {
          const t = cur.tables[cur.t];
          if (!t) { cur.phase = "kv"; continue; }
          const before = cur.after;
          if (t.rowid && !rids.has(cur.t)) rids.set(cur.t, t.ext ? "rowid" : __ridName(sql, t.name));
          const rid = t.rowid ? rids.get(cur.t) : null;
          if (t.rowid && !rid) throw new Error("NO_MOVE: the rowid of the table " + JSON.stringify(t.name).slice(0, 80) + " can't be read. Cancel this move and start it again.");
          const limit = rid ? __atOnce(sql, __MOVE_ROWS, maxBytes - bytes, n, bytes - from) : __offsetFit(sql, t, Number(before || 0), maxBytes - bytes);
          // (The border as an integer: workerd binds a JS number as a real,
          // and fts5 then reads from its first row every time)
          const read = (cols, exact) => rid
            ? sql.exec(__moveSelect(t.name, cols, rid, t.ext ? String(t.ext) : null, before === null ? null : "> CAST(? AS INTEGER)", exact) + " LIMIT " + limit, ...(before === null ? [] : [before])).toArray()
            : sql.exec(__moveSelect(t.name, cols, null, null, null, exact) + " LIMIT " + limit + " OFFSET " + Number(before || 0)).toArray();
          const list = read(t.cols, false);
          __exactInts(list, t.cols, rid, (cols) => read(cols, true));
          const page = { table: t.name, cols: t.cols, rowid: t.rowid, rows: [] };
          for (const r of list) {
            const id = r._openpolsia_rid;
            const row = !rid ? [] : [typeof id === "string" ? { $i: id } : id];
            for (const c of t.cols) row.push(__isInt(r[c]) ? r[c] : __cellOut(r[c]));
            page.rows.push(row);
            bytes += JSON.stringify(row).length;
            n++;
            if (rid) cur.after = id;
            else cur.after = Number(cur.after || 0) + 1;
            if (bytes >= maxBytes) break;
          }
          if (page.rows.length) {
            // (never the same rows again and again)
            if (String(cur.after) === String(before)) throw new Error("NO_MOVE: the copy of the table " + JSON.stringify(t.name).slice(0, 80) + " doesn't get further.");
            // (one entry a table, also when it was read in several goes)
            const last = out.rows[out.rows.length - 1];
            if (last && last.table === t.name) for (const row of page.rows) last.rows.push(row);
            else out.rows.push(page);
          }
          if (list.length < limit && page.rows.length === list.length) { cur.t++; cur.after = null; n = 0; from = bytes; }
          continue;
        }
        if (cur.phase === "kv") {
          const limit = __atOnce(sql, 128, maxBytes - bytes, n, bytes - from);
          const page = await ctx.storage.list(cur.kv === null ? { limit } : { startAfter: cur.kv, limit });
          let took = 0;
          for (const [k, v] of page) {
            const e = [k, __encVal(v, k, new Set())];
            out.kv.push(e);
            bytes += JSON.stringify(e).length;
            cur.kv = k;
            n++;
            took++;
            if (bytes >= maxBytes) break;
          }
          if (page.size < limit && took === page.size) cur.phase = "done";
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
          const page = await ctx.storage.list({ limit: __big(sql) ? 8 : 128 });
          if (!page.size) break;
          await ctx.storage.delete([...page.keys()]);
        }
        return json({ ok: true, had });
      }
      if (body.phase === "tables") {
        // Each statement makes exactly its own table and writes nothing (a
        // statement that does more is refused, the whole phase rolled back)
        // A full-text table's settings (a move's) set again before its rows
        ctx.storage.transactionSync(() => {
          for (const t of body.tables || []) {
            written += __createOne(sql, t.sql, "table", t.name);
            if (t.config && typeof t.name === "string" && __FTS5.test(String(t.sql))) written += __ftsSetConfig(sql, t.name, t.config);
          }
        });
        return json({ ok: true, written });
      }
      if (body.phase === "rows") {
        let n = 0;
        ctx.storage.transactionSync(() => {
          try { sql.exec("PRAGMA defer_foreign_keys = ON"); } catch (e) {}
          for (const page of body.rows || []) {
            const rid = page.rowid ? __ridName(sql, page.table) : null;
            if (page.rowid && !rid) throw new Error("NO_MOVE: the rowid of the table " + JSON.stringify(String(page.table)).slice(0, 80) + " can't be set.");
            const cols = (rid ? [rid] : []).concat(page.cols.map((c) => __q(c)));
            // A full-text table over external content takes a rowid it has
            // without a word, and indexes its text twice: asked here
            const ext = rid ? __extDocsize(sql, page.table) : null;
            // again: this page may be here already, whole or its first rows
            // (a step cut off, and asked again at another size)
            const into = "INSERT " + (body.again === true ? "OR IGNORE " : "") + "INTO " + __q(page.table) + " (" + cols.join(", ") + ") VALUES (";
            const q = into + cols.map(() => "?").join(", ") + ")";
            for (const row of page.rows) {
              if (ext && sql.exec("SELECT 1 FROM " + __q(ext) + " WHERE id = CAST(? AS INTEGER)", __cellIn(row[0])).toArray().length) {
                if (body.again === true) continue;
                throw new Error("UNIQUE constraint failed: " + page.table + ".rowid");
              }
              const stmt = row.some(__isInt) ? into + row.map((v) => (__isInt(v) ? "CAST(? AS INTEGER)" : "?")).join(", ") + ")" : q;
              written += Number(sql.exec(stmt, ...row.map(__cellIn)).rowsWritten) || 0;
              n++;
            }
          }
        });
        return json({ ok: true, rows: n, written, ...(body.again === true ? { again: true } : {}) });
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
              written += Number(sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))", s.name, s.seq).rowsWritten) || 0;
            }
          }
        });
        const tables = __tableCounts(sql);
        for (const o of __userObjects(sql)) if (tables[o.name] && o.type === "table" && __VTABLE.test(String(o.sql)) && !__indexedOnce(sql, o.name)) tables[o.name].index = "broken";
        return json({ ok: true, tables, kv: await __kvCount(ctx.storage), written });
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
/** The SQL helpers and the move's ops as an object runs them
 *  (scripts/do-import-workerd-test.ts runs them in workerd itself). */
export const MOVE_OPS_SOURCE = `${SCRIPT_OPS_JS}\n${MOVE_OPS_JS}`;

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
 *  (c fresh per request), or per second in an object (c.window). Since r43
 *  also uploadUrl and confirm (app-files.ts). */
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
  const get = wrap("get");
  return { get: (...a) => get(...a).then(__fileBody), head: wrap("head"), put: wrap("put"), list: wrap("list"), delete: wrap("delete"), uploadUrl: wrap("uploadUrl"), confirm: wrap("confirm") };
}
/** A file from env.FILES.get as R2's R2ObjectBody reads (RPC brings only
 *  its body): text(), json(), arrayBuffer(), blob(), bodyUsed. */
function __fileBody(f) {
  if (!f || typeof f !== "object") return f;
  let used = false;
  const take = async () => { if (used) throw new TypeError("Body has already been used."); used = true; return new Response(f.body); };
  const o = Object.assign({}, f, { arrayBuffer: async () => (await take()).arrayBuffer(), text: async () => (await take()).text(), json: async () => (await take()).json(), blob: async () => (await take()).blob() });
  return Object.defineProperty(o, "bodyUsed", { get: () => used, enumerable: true });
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
const __orig = { exec: null, put: null, delete: null, deleteAll: null, transaction: null, kvPut: null, kvDelete: null };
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
/** What app code may use of ctx.storage (since r44). Every other method or
 *  getter throws, today point-in-time recovery (getCurrentBookmark,
 *  getBookmarkForTime, onNextSessionRestoreBookmark), which acts on the
 *  whole AppHost object, OpenPolsia's part of it too; and whatever
 *  Cloudflare adds later, until it is checked and added here. */
const __STORAGE_OK = { __proto__: null, constructor: 1, sql: 1, kv: 1, get: 1, list: 1, put: 1, delete: 1, deleteAll: 1, transaction: 1, transactionSync: 1, getAlarm: 1, setAlarm: 1, deleteAlarm: 1, sync: 1 };
const __blocked = { __proto__: null };
/** Replaced on the storage's prototype for good (not configurable), with
 *  the built-ins as they were before the app's code ran (__I): not
 *  reachable from app code, OpenPolsia's own calls (__rawCtx) included.
 *  Fails (the object doesn't start) when it can't. */
function __lockStorage(s) {
  for (let o = s; o && o !== __I.proto; o = __I.getProto(o)) {
    const keys = __I.keys(o);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (__STORAGE_OK[k] === 1) continue;
      const d = __I.desc(o, k);
      const getter = !!(d && (d.get || d.set));
      const mine = __blocked[k];
      if (!d || (typeof d.value !== "function" && !getter) || (mine && (d.value === mine || d.get === mine))) continue;
      const name = typeof k === "string" ? k : "this method";
      const stub = mine || (__blocked[k] = function () { throw new Error("ctx.storage." + name + " isn't available to apps on OpenPolsia (SQL, the key-value API, transactions, alarms and sync are)."); });
      const to = getter ? { get: stub, set: stub, configurable: false, enumerable: !!d.enumerable } : { value: stub, writable: false, configurable: false, enumerable: !!d.enumerable };
      try { __I.define(o, k, to); } catch (e) { __I.define(s, k, to); }
    }
  }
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
  __lockStorage(s);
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
  // (since r44: also read-only while moving or frozen, as delete)
  __replace(s, "deleteAll", (orig) => function (...a) {
    const owner = __owners.get(this);
    try { __guard(owner, "shrink"); } catch (e) { return Promise.reject(e); }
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
      if (p === "put" || p === "delete" || p === "deleteAll" || p === "transaction") return raw(p);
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
        const res = await __scriptOp(__rawCtx(this.ctx), this.env, op, request);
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
      // An email for the app (email/app-email.ts): kept by the platform while the database is full
      if (op === "${EMAIL_OP}") {
        let res;
        if (size > LIMIT) res = json({ ok: false, error: "This app's database is full: it takes no email until data is deleted (runAppScript)." });
        else res = await __email(request, typeof this.email === "function" ? (message, waitUntil) => this.email(message, this.env, { waitUntil, passThroughOnException() {} }) : null);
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
      res = __unchanged(res);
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

// ---------- KV namespaces and R2 buckets (app-config.ts kv, r2) ----------

/**
 * A KV namespace's object (inside the app's sandbox, wrapped like the app's
 * own classes: the write guard, rows and size counted). Tables kv (key,
 * value as TEXT or BLOB, metadata JSON, expiration in seconds, chunks),
 * kv_chunk (the pieces of a large value) and kv_part (an import's large
 * value while it comes in parts: stage, then commit). Expired keys are never read and
 * are deleted on later writes, 500 at a time, at most hourly per instance.
 * Its methods get checked arguments from the binding (KV_CLIENT_JS) and
 * check the sizes again. Methods starting with "_" can't be called by RPC.
 */
const KV_STORE_JS = `const __KVL = ${JSON.stringify(KV_LIMITS)};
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

/**
 * env.<KV binding> in the app's sandbox: the Workers KV API on the
 * namespace's object (through env.__OBJECTS, like env.OBJECTS' calls).
 * get(key | keys[], type | {type}) with "text", "json", "arrayBuffer" and
 * "stream"; getWithMetadata; put(key, value, {expiration, expirationTtl,
 * metadata}) with a string, ArrayBuffer, typed array or ReadableStream;
 * delete; list({prefix, limit, cursor}). cacheTtl is accepted and ignored
 * (no cache in front: every read is current).
 */
const KV_CLIENT_JS = `const __KVC = ${JSON.stringify(KV_LIMITS)};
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

// ---------- D1 databases (app-config.ts d1) ----------

/** What env.<D1 binding> refuses or caps: a query's rows at most
 *  `resultBytes` (about, as sent back), at most `batchStatements` in one
 *  batch, the bookmark's key in the object's key-value storage (_cf_KV,
 *  never in its tables). */
export const D1_LIMITS = { resultBytes: 30_000_000, batchStatements: 10_000, bookmarkKey: "__d1_bookmark" } as const;

/** The PRAGMAs D1 runs (https://developers.cloudflare.com/d1/sql-api/sql-statements/);
 *  every other one is refused, as on D1 ("not authorized"). Also as table
 *  functions (pragma_table_info(...)). */
export const D1_PRAGMAS = [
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
] as const;

/**
 * A D1 database's object (inside the app's sandbox, wrapped like the app's
 * own classes: the write guard, rows and size counted, the import mark).
 * The app's tables are the object's own tables, nothing of the platform's
 * among them but the import and served marks (_openpolsia_*, which SQL
 * here can't name, like D1's _cf_KV).
 *
 * - query(list, batch, first): statements [{sql, params}], each on its
 *   own or (batch) all in one transaction (an error rolls them all back):
 *   per statement its columns, rows as arrays and D1's meta (changes,
 *   last_row_id, rows_read, rows_written, size_after, changed_db). first:
 *   only the first row is read.
 * - execLines(lines): D1's exec: each non-empty line a statement (or several
 *   with ;), all lines in one transaction; an error rolls them all back and
 *   is D1's "Error in line 1: <the first line>: <the error>".
 * - query: one statement in a transaction of its own too (a string with
 *   several statements: all or none, the last one's rows, as D1).
 * - Refused before SQLite sees it (__d1Refuse), as D1 does: transaction
 *   statements (BEGIN, COMMIT, SAVEPOINT, ...: batch is the transaction),
 *   ATTACH, DETACH, VACUUM, load_extension, PRAGMAs other than D1's, names
 *   starting with _cf_ or _openpolsia_. SQLite itself refuses sqlite_
 *   names for new objects.
 * - The bookmark: a sequence that grows by one with each call that changed
 *   the database, kept in the object's key-value storage; with one primary
 *   every read is current, so any bookmark is met at once.
 * Errors come back as text with D1's prefix (D1_ERROR, D1_EXEC_ERROR), never
 * thrown, so the binding throws them as D1 does.
 */
const D1_STORE_JS = `const __D1L = ${JSON.stringify(D1_LIMITS)};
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

/**
 * env.<D1 binding> in the app's sandbox: D1's Workers API on the database's
 * object (through env.__OBJECTS, like env.OBJECTS' calls), with D1's
 * shapes: prepare(sql).bind(...).first(column?) / all() / run() / raw({
 * columnNames }); batch([...]) as one transaction; exec(text) line by line;
 * withSession(constraint | bookmark) with getBookmark(). Values in: null,
 * numbers, strings, booleans as 1 and 0, ArrayBuffer, typed arrays and
 * arrays of bytes as BLOBs; anything else (undefined, objects, bigint) is
 * D1's D1_TYPE_ERROR. Values out: BLOBs as arrays of numbers. dump() is
 * refused, as on D1's current databases.
 */
const D1_CLIENT_JS = `function __d1Error(text) {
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

// ---------- Queues (app-config.ts queues; research/queues.md) ----------

/**
 * A queue's object (inside the app's sandbox, wrapped like the app's own
 * classes: rows and size counted). Table msg (seq, a random id, the body as
 * TEXT or BLOB, its content type, enqueued_at, visible_at, attempts: failed
 * deliveries so far) and lease (the seqs of the delivery in progress: when
 * the object restarts in the middle of one, they count as a failed attempt
 * on the next alarm).
 *
 * send(list) inserts (guarded: no sends while the company's objects are
 * full or read-only) and sets the object's alarm (through the AppHost:
 * facets can't set their own) for when a batch is due: at once when
 * max_batch_size messages are ready, else max_batch_timeout after the first
 * ready one, and in any case when the oldest message turns 4 days old. The
 * alarm delivers batches to the app's own queue(batch, env, ctx) handler
 * (export default { queue }) in this object, with the app's env, up to
 * QUEUE_LIMITS.rounds batches, then sets the next alarm. After the handler:
 * ack()ed messages go, retry()ed ones come back after their delay;
 * returning acks the rest, a throw retries the rest. A message that failed
 * max_retries + 1 times goes to the dead-letter queue (another queue object
 * of the app) or is dropped, with a log line (appLogs). The delivery's own
 * bookkeeping (lease, deletes, retries) is unguarded but counted, so a
 * full company still drains its queues. __QC: the consumers' settings by
 * queue name (app-config.ts).
 *
 * Shards: a queue starts as one object (shard 0, named by the queue, as
 * before) and spreads over more under load: "jobs#1" ... "jobs#<width-1>",
 * each with its own messages, alarm and one delivery at a time. Shard 0
 * keeps the width (table qmeta); producers (__qSendTo) learn it from shard
 * 0's answers, keep it widthCacheMs and send each batch to a random shard
 * below it. A shard that is behind (2 batches ready, or its oldest ready
 * message lagMs past its batch timeout) for longer than behindMs tells
 * shard 0 (grow) what it measured (messages a second in and delivered, its
 * backlog), and shard 0 sets the width that inflow needs (__qTarget; r28:
 * before, the width doubled after a batch timeout) when new messages came
 * in meanwhile (more shards only help new messages), at most every
 * growGapMs, up to max_concurrency (else defaultShards; at most
 * maxShards), keeping leaseReserve of the company's busy objects free (the
 * AppHost says how many with each call). With no
 * shard behind for shrinkAfterMs, shard 0 halves it: shards past the width
 * get no new messages and deliver what they hold, then sit idle (an idle
 * object costs nothing). Each shard sends its dead letters through the
 * same path. A send is stored once: after its commit nothing fails it
 * (producers try shard 0 only after a refusal before the insert).
 *
 * Out of subrequests (Cloudflare counts them over an instance's life):
 * the batch that ran out isn't an attempt when this instance delivered
 * before (others used them up); in a fresh instance it is a failed
 * attempt, retried with a backoff (a handler that needs over 1,000 calls
 * per batch reaches max_retries and the dead-letter queue); also when its
 * waitUntil work ran out. The queue's own calls out of them (its next
 * alarm, shard 0, the dead-letter queue) are a log line, not an error of
 * the alarm (r28). The instance delivers nothing more: its alarms return
 * at once until it is restarted. The answer says spent: the AppHost
 * restarts the object once idle and sets its alarm (this instance can't:
 * setAlarm is a subrequest).
 */
const QUEUE_STORE_JS = `const __QL = ${JSON.stringify(QUEUE_LIMITS)};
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

/**
 * env.<queue producer binding> in the app's sandbox: the Queues producer
 * API on the queue's object (through env.__OBJECTS, like KV's calls).
 * send(body, {contentType, delaySeconds}) and sendBatch([{body,
 * contentType, delaySeconds}], {delaySeconds}); contentType "v8" (the
 * default; kept as tagged JSON with what structured clone keeps: Date, Map,
 * Set, bytes, BigInt, undefined, RegExp, Error), "json", "text" or "bytes";
 * the producer's delivery_delay is the default delay. __qDec reads the
 * tagged JSON back (in the queue's object).
 */
const QUEUE_CLIENT_JS = `const __QLC = ${JSON.stringify(QUEUE_LIMITS)};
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

/**
 * env.<R2 binding> in the app's sandbox: the R2 Bucket API's common part on
 * env.FILES, the bucket's objects under r2/<bucket>/ of the app's files
 * (env.FILES' limits, metering and file-name rules apply). get(key,
 * {range}), head, put(key, value, {httpMetadata}), delete(key | keys[]),
 * list({prefix, delimiter: "/", cursor, limit}). Of httpMetadata only the
 * content type is kept; customMetadata, onlyIf, checksums and multipart
 * uploads aren't there.
 */
/** env.FILES' largest file (files.ts MAX_FILE_BYTES) */
const MAX_STREAM_BYTES = 100 * 1024 * 1024;
const R2_JS = `function __r2Of(files, bucket) {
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

/** The request's ctx, for the helper's work after the answer (handleAuth
 *  sends a sign-in link after answering: an address with access answers as
 *  fast as one without). A WeakMap on globalThis: the helper module reads it. */
const BIND_CTX_JS = `function __bindCtx(request, ctx) {
  try { (globalThis[Symbol.for("openpolsia.ctx")] ||= new WeakMap()).set(request, ctx); } catch (e) {}
}`;

/** ctx.cache of a worker with cache.enabled in its wrangler config
 *  (app-front.ts), Cloudflare's purge() and invalidate(). Either empties
 *  everything cached of this app environment, whatever tags or prefixes it
 *  names (why: CompanyApps.purgeCache). */
const CTX_CACHE_JS = `function __ctxCache(ctx, env) {
  const b = env && env.${CACHE_BINDING};
  if (!b || !ctx) return;
  const purge = async (o) => {
    if (!o || !(o.purgeEverything || (Array.isArray(o.tags) && o.tags.length) || (Array.isArray(o.pathPrefixes) && o.pathPrefixes.length))) throw new TypeError("Name what to purge: tags, pathPrefixes or purgeEverything: true.");
    return b.purge();
  };
  try { Object.defineProperty(ctx, "cache", { value: Object.freeze({ purge, invalidate: purge }), configurable: true }); } catch (e) {}
}`;

/** The built-ins __lockStorage uses, as they are when this runs: in the
 *  caches module, which imports nothing and is the wrapper's first import,
 *  so no other code (the app's) can have replaced them yet (a wrapper
 *  without that module takes them itself, later). */
const INTRINSICS_JS = "Object.freeze({ proto: Object.prototype, getProto: Object.getPrototypeOf, keys: Reflect.ownKeys, desc: Object.getOwnPropertyDescriptor, define: Object.defineProperty })";

/** The app's global `caches` (Cloudflare's Cache API), which the Worker
 *  Loader doesn't give: match, put and delete go to the platform's cache
 *  through AppCache (app-cache.ts), which keeps each app environment apart.
 *  A module of its own, imported before the app's code, so a
 *  `const cache = caches.default` at the top of a file gets it too. */
export function cachesModuleSource(): string {
  return `/** For the wrapper (since r44): the built-ins before any other code
 *  ran. This module imports nothing (the worker's env comes from the
 *  wrapper, __cachesEnv), so no module runs before it. */
export const __I = ${INTRINSICS_JS};
let envOf = () => null;
export function __cachesEnv(f) { if (typeof f === "function") envOf = f; }
const binding = () => {
  const e = envOf();
  const b = e && e.${CACHE_BINDING};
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

/** A preview's request (TIMING_HEADER): when its handler began and how long
 *  it took, its calls to env.DB, KV and queues added up, and the first one
 *  with AppObjects.callTimed's parts. The request gets bindings of its own
 *  for that, so requests at the same time don't mix. A request without the
 *  header: one look at it. */
const TIMING_JS = `function __timed(request, env) {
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

/** The default export of a worker without class App (export default {
 *  fetch }, or a WorkerEntrypoint class): the same fetch, with its console
 *  lines and exceptions captured, and env.OBJECTS. */
const PLAIN_MAIN_JS = `const target = user.default;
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
      if (request.headers.get("${OP_HEADER}") === "${EMAIL_OP}") return __email(request, typeof this.email === "function" ? (message, waitUntil) => {
        // (this.ctx is this email's own: its waitUntil work is part of the run too)
        try { Object.defineProperty(this.ctx, "waitUntil", { value: waitUntil, configurable: true }); } catch (e) {}
        return this.email(message, this.env, { waitUntil, passThroughOnException() {}, props: this.ctx && this.ctx.props, cache: this.ctx && this.ctx.cache });
      } : null);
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
      if (request.headers.get("${OP_HEADER}") === "${EMAIL_OP}") return __email(request, target && typeof target.email === "function" ? (message, waitUntil) => target.email(message, e, { waitUntil, passThroughOnException() {}, props: ctx && ctx.props, cache: ctx && ctx.cache }) : null);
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

/**
 * The module in front of every worker app (WRAPPER_MODULE). It runs in the
 * app's own sandbox, so the size check is a cost guard, not a security
 * wall; the query rollback keeps queryAppDb read-only whatever the SQL
 * does. Console lines and exceptions are captured (LOG_CAPTURE_JS).
 * `classes`: the Durable Object classes it exports (env.OBJECTS), each
 * wrapped; `appClass`: requests go to class App (no default export of its
 * own); else the default export is the app's fetch handler.
 */
export type WrapperOptions = {
  soft: number;
  hard: number;
  classes: string[];
  appClass: boolean;
  scriptPath?: string;
  entry?: string;
  aliases?: Record<string, string>;
  kv?: string[];
  d1?: string[];
  r2?: Record<string, string>;
  queues?: AppConfig["queues"];
  /** CACHES_MODULE is among the modules (r31) */
  caches?: boolean;
  /** cache.enabled: ctx.cache (r31) */
  cache?: boolean;
};

export function wrapperSource(o: WrapperOptions): string {
  const classes = o.classes.filter((c) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c) && c !== "default" && c !== "Main");
  const envName = (n: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n) && n !== "OBJECTS" && n !== "__OBJECTS" && n !== "FILES";
  // env names of Durable Object bindings (app-config.ts), for exported classes only
  const aliases: Record<string, string> = {};
  for (const [name, cls] of Object.entries(o.aliases || {})) if (classes.includes(cls) && envName(name)) aliases[name] = cls;
  // KV namespaces (their class is OpenPolsia's) and R2 buckets (app-config.ts)
  const kv = classes.includes(KV_CLASS) ? (o.kv || []).filter((n) => envName(n) && !(n in aliases)) : [];
  const d1 = classes.includes(D1_CLASS) ? (o.d1 || []).filter((n) => envName(n) && !(n in aliases) && !kv.includes(n)) : [];
  const r2: Record<string, string> = {};
  // (an R2 binding named FILES replaces env.FILES, as on Cloudflare)
  for (const [name, bucket] of Object.entries(o.r2 || {})) if ((envName(name) || name === "FILES") && !(name in aliases) && !kv.includes(name) && !d1.includes(name) && /^[a-z0-9-]{3,63}$/.test(bucket)) r2[name] = bucket;
  // Queues (app-config.ts): producers on env, consumers' settings in the queues' objects
  const queues = classes.includes(QUEUE_CLASS) ? o.queues || {} : {};
  const producers: Record<string, { queue: string; delay?: number }> = {};
  for (const [name, p] of Object.entries(queues.producers || {})) if (envName(name) && !(name in aliases) && !kv.includes(name) && !d1.includes(name) && !(name in r2)) producers[name] = p;
  const own = (c: string) => (c === KV_CLASS ? "__KVStore" : c === D1_CLASS ? "__D1Store" : c === QUEUE_CLASS ? "__QueueStore" : `user.${c}`);
  const usesDO = classes.includes(KV_CLASS) || classes.includes(D1_CLASS) || classes.includes(QUEUE_CLASS);
  return `${o.caches ? `import { __I, __cachesEnv } from ${JSON.stringify("./" + CACHES_MODULE)};\n` : `const __I = ${INTRINSICS_JS};\n`}import * as user from ${JSON.stringify("./" + (o.entry || "index.js"))};
${o.scriptPath ? `import * as __script from ${JSON.stringify("./" + o.scriptPath)};` : "const __script = null;"}
import { DurableObject as __DO } from "cloudflare:workers";
${o.caches ? `import * as __cw from "cloudflare:workers";\n__cachesEnv(() => __cw.env);` : ""}
${classes.includes(KV_CLASS) ? `${KV_STORE_JS}\n${KV_CLIENT_JS}` : ""}
${classes.includes(D1_CLASS) ? `${D1_STORE_JS}\n${D1_CLIENT_JS}` : ""}
${classes.includes(QUEUE_CLASS) ? `${QUEUE_STORE_JS.replace("__QUEUE_CONSUMERS__", () => JSON.stringify(queues.consumers || {}))}\n${QUEUE_CLIENT_JS}` : ""}
${Object.keys(r2).length ? R2_JS : ""}
${LOG_CAPTURE_JS}
${SCHEDULED_JS}
${EMAIL_JS}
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
${OBJECTS_JS.replace("__CLASS_LIST__", JSON.stringify(classes))
  .replace("__ALIAS_LIST__", () => JSON.stringify(aliases))
  .replace("__KV_NAMES__", () => JSON.stringify(kv))
  .replace("__D1_NAMES__", () => JSON.stringify(d1))
  .replace("__R2_BUCKETS__", () => JSON.stringify(r2))
  .replace("__QUEUE_PRODUCERS__", () => JSON.stringify(producers))}
${o.appClass ? "" : PLAIN_MAIN_JS.replace("__CTX_CACHE__", () => (o.cache ? CTX_CACHE_JS : "const __ctxCache = () => {};"))}
${classes.map((c) => `export const ${c} = __wrapObject(${own(c)}, ${JSON.stringify(c)});`).join("\n")}
`;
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

const TAGS = new Map();
/** A strong ETag of a file: its length and a 64-bit hash (cyrb53's), once per file. */
function tagOf(path) {
  let t = TAGS.get(path);
  if (!t) {
    const s = FILES[path];
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    t = '"' + s.length.toString(36) + "-" + (h2 >>> 0).toString(36) + "-" + (h1 >>> 0).toString(36) + '"';
    TAGS.set(path, t);
  }
  return t;
}

/** Serve the app's own files, like a static app: GET and HEAD only, 404.html for missing pages.
 *  The browser asks again each time (a deploy shows at once); the cache in front may keep a file a minute.
 *  When the visitor has the file already (If-None-Match) and the app answers with this very
 *  response, the wrapper sends a 304 instead: a page the app changes is sent whole (copying
 *  its headers to the changed page? headers.delete("etag"): the file's tag isn't the page's). */
export function serveFiles(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  let file = findFile(new URL(request.url).pathname), status = 200;
  if (!file) {
    status = 404;
    file = Object.prototype.hasOwnProperty.call(FILES, "404.html") ? { path: "404.html", content: FILES["404.html"] } : null;
    if (!file) return page(404, "Page not found", "This page doesn't exist.");
  }
  const headers = { "content-type": typeOf(file.path), "cache-control": "public, max-age=0, must-revalidate, s-maxage=60", "x-content-type-options": "nosniff" };
  if (status === 200) headers.etag = tagOf(file.path);
  const res = new Response(request.method === "HEAD" ? null : file.content, { status: status, headers: headers });
  const has = status === 200 && request.headers.get("if-none-match");
  if (has && (has.trim() === "*" || has.split(",").some((t) => t.trim().replace(/^W\\//, "") === headers.etag))) {
    try { (globalThis[Symbol.for("openpolsia.unchanged")] ||= new WeakMap()).set(res, headers.etag); } catch (e) {}
  }
  return res;
}

/** A sign-up form post: POST to /signup. */
export function isSignup(request) {
  const p = new URL(request.url).pathname;
  return request.method === "POST" && (p === "/signup" || p === "/signup/");
}

const LIST_VERIFY = "https://list.openpolsia.internal/verify";
const HUMAN_PASSES = new WeakMap();

/** Whether the visitor passed OpenPolsia's Turnstile check (the widget's
 *  token, the form's cf-turnstile-response field): true where the widget
 *  isn't asked for (the company's own domain, a preview), and for a token
 *  that passes (once: Cloudflare takes a token once). With the form's
 *  email, subscribe of that address with the same request needs no second
 *  token. */
export async function verifyHuman(request, token, email) {
  let r = null;
  try {
    const res = await fetch(LIST_VERIFY, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host: new URL(request.url).host, token: String(token || "").trim().slice(0, 4096), email: String(email || "").trim().slice(0, 254) }) });
    r = await res.json().catch(() => null);
  } catch (e) {}
  if (r && typeof r.pass === "string") HUMAN_PASSES.set(request, r.pass);
  return !!r && (r.human === "ok" || r.human === "off");
}

/** Ask for the company's newsletter for a ticked box: OpenPolsia emails a
 *  confirmation link (double opt-in) once the company's list is on. o:
 *  { email, consent (the box's words), form (a name for the form), ref }.
 *  Answers "pending" (a confirmation is on its way), "confirmed", "off"
 *  (the list isn't on yet), "robot" (no verifyHuman on our apps domain),
 *  "no-check" (without a card, while that check can't be made yet: nothing
 *  sent) or "unavailable". Never throws. */
export async function subscribe(request, o) {
  o = o || {};
  const url = new URL(request.url);
  let page = null;
  try {
    const r = new URL(request.headers.get("referer") || "");
    if (r.host === url.host) page = r.pathname.slice(0, 200);
  } catch (e) {}
  const ref = String(o.ref || "").toLowerCase();
  try {
    const res = await fetch(LIST_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: String(o.email || "").trim().slice(0, 254), newsletter: true, form: String(o.form || "").slice(0, 60), page: page, ref: /^[a-z0-9][a-z0-9._-]{0,39}$/.test(ref) ? ref : null, consent: String(o.consent || "").slice(0, 300), host: url.host, pass: HUMAN_PASSES.get(request) || null, token: String(o.token || "").trim().slice(0, 4096) })
    });
    const r = await res.json().catch(() => null);
    return r && typeof r.newsletter === "string" ? r.newsletter : "unavailable";
  } catch (e) {
    return "unavailable";
  }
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
` + AUTH_HELPER_JS + CALLER_HELPER_JS;
}

/**
 * Open Access (since r42; openpolsia.json "open", app-open-gate.ts), part of
 * "./__openpolsia.js": getCaller(request, env) is who calls an app with
 * "open", as the platform's edge counted and charged the call before the
 * app ran: { id, kind, paid, balance } (kind "ip", "email", "google",
 * "microsoft", "firmkit" or "key"; balance in cents), or null (no "open",
 * or not a visitor's call: a cron, callApp). The id is stable per identity
 * and anonymous (for "ip" a new one each UTC day), so it fits a name for
 * the app's own objects: env.OBJECTS.User.get(caller.id). Visitors can't
 * set the header: the edge removes theirs.
 */
const CALLER_HELPER_JS = String.raw`
// ---------- Open Access: getCaller ("open" in openpolsia.json or firmkit.json) ----------
const CALLER_HEADER = "${CALLER_HEADER}";
export function getCaller(request, env) {
  const raw = request && request.headers && request.headers.get(CALLER_HEADER);
  if (!raw) return null;
  try {
    const c = JSON.parse(raw);
    return c && typeof c.id === "string" ? { id: c.id, kind: String(c.kind), paid: c.paid === true, balance: Number(c.balance) || 0 } : null;
  } catch (e) {
    return null;
  }
}
`;

/**
 * Sign-in for an app's own users (app-auth.ts), part of "./__openpolsia.js":
 * handleAuth(request, env, opts) answers /auth/*, getUser(request, env)
 * reads the session. Needs openpolsia.json (or firmkit.json) "auth": true
 * (env.AUTH_SECRET, env.AUTH_URL: the broker; env.RESEND_KEY for the email
 * links). opts: { name (for pages and emails), allowed: async (email, { team })
 * => true/false (who may sign in; everyone without it) }.
 * - GET /auth/login?next=/path: a sign-in page (Google, Microsoft, email).
 * - GET /auth/google and /auth/microsoft?next=/path (since r24): a random s
 *   in a cookie sealed with AUTH_SECRET (10 minutes), then the broker with
 *   SHA-256(s) as the state.
 * - GET /auth/callback: the sealed cookie first (no cookie, or a token
 *   for another state: refused before the token is spent), then the token,
 *   checked by AppGateway (this app environment only, single-use), an
 *   unverified email and an address opts.allowed refuses turned away;
 *   then the session. A leaked token can't sign in another browser.
 * - POST /auth/email with an email field (form or JSON; this site's own
 *   pages only): the platform's throttle (per app and per visitor a day),
 *   then, if allowed, a link signed with AUTH_SECRET with a single-use id,
 *   valid 15 minutes, emailed from the company address after the answer
 *   (the request's ctx.waitUntil, through the wrapper). Everyone gets the
 *   same answer, as fast. GET of the link shows a button; only its
 *   same-origin POST signs in (mail scanners open links), once.
 * - POST /auth/logout (this site's own pages): the session cookie removed;
 *   GET shows a Sign out button.
 * env.COMPANY's pass (since r37): the platform's answer to /verify (Google,
 * Microsoft) carries a pass signed with a key only the platform has;
 * startSession keeps it in __Host-op_pass for its time (12 hours); logout
 * and any other sign-in (an email link too) remove it.
 * The session: __Host-op_session, HttpOnly, Secure, SameSite=Lax, 30 days,
 * the user signed with AUTH_SECRET (no database needed). Apps on the apps
 * domains are same-site to each other, so getUser answers null for a
 * request that changes something (not GET or HEAD) unless it comes from
 * this app's own pages (Sec-Fetch-Site same-origin, or its Origin), and
 * for a WebSocket upgrade unless its Origin is the app's own. User ids are
 * the platform's per company (g_ Google, m_ Microsoft, e_ email) and
 * survive signOutUsers.
 * The team (since r24): getUser's user.team is that email's role in the
 * app's company on the platform ("owner", "admin", "member" or null),
 * asked live (AUTH_API /team, answered by AppGateway for the app's own
 * company only) once per request object, so a removal counts at once;
 * allowed() gets it as its second argument; teamOf(env, email) asks it for
 * any address (a cron's recipients). Unreachable: null (closed). Only for a
 * session from handleAuth's verified flows (Google, Microsoft, a link
 * emailed to that address) or the agent proof: a session the app made
 * (signIn, a signInLink it didn't email) or one from before r24 has team null.
 * Claude for a founder (callApp, app-auth.ts AGENT_HEADER; since r23):
 * handleAuth checks the platform's proof (sealed with AUTH_SECRET, this
 * method, path and body, a minute) and opts.allowed, answers 401 or 403 itself,
 * and getUser then returns { ..., via: "agent", team } for that request only,
 * also for a POST (the proof is its CSRF check); no cookie is read or set.
 */
export const AUTH_HELPER_JS = String.raw`
// ---------- Sign-in: handleAuth and getUser (openpolsia.json or firmkit.json "auth": true) ----------
const AUTH_PREFIX = "/auth";
const AUTH_SETTINGS = "openpolsia.json (or firmkit.json)";
const AUTH_COOKIE = "__Host-op_session";
const AUTH_STATE_COOKIE = "__Host-op_auth_state";
// env.COMPANY's pass (since r37, app-auth.ts COMPANY_PASS): the platform's,
// from a Google or Microsoft sign-in; the app can't make one, env.COMPANY reads it
const PASS_COOKIE = "__Host-op_pass";
const AUTH_API = "https://auth.openpolsia.internal";
const SESSION_DAYS = 30;
const LINK_MINUTES = 15;
const AGENT_HEADER = "x-openpolsia-agent";
// Set by the platform's edge on a visit to one of the app's users' own
// domains (since r35, app-serve.ts USERS_DOMAIN_HEADER): their DNS isn't the
// app's, so no session starts and no sign-in link is made there
const USERS_DOMAIN_HEADER = "x-openpolsia-users-domain";
const NOT_HERE = "Sign-in happens on the app's own address, not on this domain.";
const onUsersDomain = (request) => request.headers.get(USERS_DOMAIN_HEADER) === "1";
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
  if (onUsersDomain(request)) return new Response(NOT_HERE, { status: 403, headers: { "cache-control": "no-store" } });
  return startSession(request, env, user, next, false);
}
/** The session cookie; platform: true only from handleAuth's verified flows (Google, Microsoft, a link it emailed).
 *  granted: the platform's answer, with env.COMPANY's pass when it gave one (kept as it is, in its own
 *  cookie, for its time); any other sign-in clears an older pass. */
async function startSession(request, env, user, next, platform, granted) {
  const exp = Date.now() + SESSION_DAYS * 86400000;
  const value = await seal(env, "session", { user: { id: String(user.id), email: String(user.email).toLowerCase(), name: user.name || null, picture: user.picture || null, via: user.via || null }, exp: exp, src: platform ? "platform" : "app" });
  const pass = platform && granted && typeof granted.pass === "string" && /^[A-Za-z0-9_.-]{20,3000}$/.test(granted.pass) ? granted.pass : null;
  const passAge = pass ? Math.max(60, Math.min(SESSION_DAYS * 86400, Math.floor(Number(granted.passMs) / 1000) || 3600)) : 0;
  return go(localPath(next), 303, [cookieLine(AUTH_COOKIE, value, SESSION_DAYS * 86400), cookieLine(AUTH_STATE_COOKIE, "", 0), cookieLine(PASS_COOKIE, pass || "", passAge)]);
}

/** A link that signs this email address in, once, within 15 minutes: for an
 *  email. Its session has no team: only links sendSignInLink emailed (the
 *  mailbox proven) do. */
export async function signInLink(request, env, email, next) {
  return linkFor(request, env, email, next, false);
}
async function linkFor(request, env, email, next, mailed) {
  if (onUsersDomain(request)) throw new Error(NOT_HERE);
  const e = String(email || "").trim().toLowerCase();
  if (!validEmail(e)) throw new Error("Not an email address.");
  const t = await seal(env, "link", { email: e, next: localPath(next), jti: b64u(crypto.getRandomValues(new Uint8Array(16))), exp: Date.now() + LINK_MINUTES * 60000, m: mailed ? 1 : 0 });
  return new URL(request.url).origin + AUTH_PREFIX + "/email?t=" + encodeURIComponent(t);
}

/** Email that link from the company address (needs "auth": true). Answers { ok: true } or { error }. */
export async function sendSignInLink(request, env, email, next, opts) {
  if (!env.RESEND_KEY) return { error: 'Sending sign-in links needs "auth": true in ' + AUTH_SETTINGS + ' (and no RESEND_KEY of your own in "secrets").' };
  let link;
  if (onUsersDomain(request)) return { error: NOT_HERE };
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
    return startSession(request, env, { id: answer.user.id, email: answer.user.email, name: answer.user.name, picture: answer.user.picture, via: via }, next, true, answer);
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
      // (no company pass from a link: an email link opens no company data, env.COMPANY)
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
    return go(next, 303, [cookieLine(AUTH_COOKIE, "", 0), cookieLine(PASS_COOKIE, "", 0)]);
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
