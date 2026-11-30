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
// - runtimeModuleSource(): "./__openpolsia.js", a helper module an app may
//   import: serveFiles(request) serves the app's own files (as a static app
//   would), handleSignup(request, sql) saves a sign-up form in the app's
//   signups table. SIGNUP_WORKER_TEMPLATE is the standard index.js that
//   uses both (the "add a sign-up form" recipe the AI gets).
//
// Requests from visitors never carry x-openpolsia-* headers: serveFromWorker
// removes them, so only the company DO can send an internal operation.

/** Bump when the wrapper or the runtime module changes (part of the loader id). */
export const RUNTIME_VERSION = "r3";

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

/** The module in front of a worker app without class App (index.js with
 *  export default { fetch }, or a WorkerEntrypoint class): the same fetch,
 *  with its console lines and exceptions captured (LOG_CAPTURE_JS). */
export function plainWrapperSource(): string {
  return `import * as user from "./index.js";
${LOG_CAPTURE_JS}
const target = user.default;
let Main;
if (typeof target === "function") {
  Main = class extends target {
    async fetch(request) {
      let res;
      try { res = await super.fetch(request); } catch (e) { return __crash(e); }
      return __withLogs(res);
    }
  };
} else {
  Main = {
    async fetch(request, env, ctx) {
      let res;
      try {
        if (!target || typeof target.fetch !== "function") throw new Error("index.js has no fetch handler: export default { async fetch(request) { ... } }");
        res = await target.fetch(request, env, ctx);
      } catch (e) { return __crash(e); }
      return __withLogs(res);
    }
  };
}
export default Main;
`;
}

/** The module in front of an App class. It runs in the app's own sandbox, so
 *  the size check is a cost guard, not a security wall; the query rollback
 *  keeps queryAppDb read-only whatever the SQL does. Console lines and
 *  exceptions are captured like in plainWrapperSource. */
export function wrapperSource(maxDbBytes: number, hardDbBytes: number): string {
  return `import * as user from "./index.js";
${LOG_CAPTURE_JS}
const LIMIT = ${maxDbBytes}, HARD = ${hardDbBytes};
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
export class App extends user.App {
  async fetch(request) {
    let size = -1;
    try { size = this.ctx.storage.sql.databaseSize; } catch {}
    if (request.headers.get("${OP_HEADER}") === "query") {
      const res = await readOnlyQuery(this.ctx, request);
      res.headers.set("${DB_BYTES_HEADER}", String(size));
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
    try { size = this.ctx.storage.sql.databaseSize; } catch {}
    let out;
    try { out = new Response(res.body, res); } catch (e) { return res; }
    out.headers.set("${DB_BYTES_HEADER}", String(size));
    return __attachLogs(out);
  }
}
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
