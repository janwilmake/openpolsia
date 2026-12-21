// What the platform and the code in an app's sandbox (app-runtime.ts) share:
// the modules' names, headers, internal operations, limits, and what can be
// told from an app's files. Platform code imports these from here, never
// from app-runtime.ts: production runs the frozen runtimes (runtimes/) and
// doesn't have that file (check:app-part, scripts/build-two-files.mjs).
// These values go into the sandbox too, so a change to one is a change to
// the runtime (the rules in app-runtime.ts).
import { isBase64Path } from "../files/image-types";

export const WRAPPER_MODULE = "__openpolsia_main.js";
export const RUNTIME_MODULE = "__openpolsia.js";
/** The session cookie of our sign-in ("auth": AUTH_HELPER_JS, the same name) */
export const APP_SESSION_COOKIE = "__Host-op_session";
/** The app's `caches` (cachesModuleSource), loaded before the app's code */
export const CACHES_MODULE = "__openpolsia_caches.js";
/** The env name of the binding behind it (AppCache, app-cache.ts) */
export const CACHE_BINDING = "__CACHE";
export const DB_BYTES_HEADER = "x-openpolsia-db-bytes";
/** An imported object's mark (do-import.ts): the import's run, and whether
 *  the app (its requests or a script) changed rows since (then a new import
 *  asks for replace). */
export const IMPORT_MARK_TABLE = "_openpolsia_import";
/** An object's lasting mark that the app was served from it (a request,
 *  RPC call, alarm or socket; not a move): an import's fresh never holds
 *  then, also when the platform's record of the object is missing */
export const SERVED_MARK_TABLE = "_openpolsia_served";
/** A full-text table's statement (fts5; the name in any quoting): an
 *  import's schema check (do-import.ts) and, inside the sandbox, a move's
 *  and a restore point's copy (app-runtime.ts __createOne, __virtuals). */
export const FTS5_TABLE = /^\s*CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|`[^`]*`|\[[^\]]*\]|[^\s("'`[]+)\s+USING\s+fts5\s*\(/i;
/** What an object on a runtime before r36 answers for a full-text table
 *  (a move or a restore point): it copies them once the app is deployed
 *  again (a new deploy gets the current runtime). */
export const FTS_MIN_RUNTIME = "r36";
export function oldRuntimeFtsHint(error: string): string {
  return /virtual table \(full-text search\), which a (move can't copy yet|restore point can't hold)/.test(error) ? `${error} Deploy the app again (deployApp): its new version runs on the current runtime, which copies full-text tables (fts5); then try again.` : error;
}
/** Response header of an object's answer: what it used since its last
 *  answer, "rowsRead,rowsWritten,wsMessages,wsMs" (usage.ts). Set by the
 *  wrapper only; never reaches a visitor. */
export const USAGE_HEADER = "x-openpolsia-usage";
/** env.FILES calls per request of a stateless app, and per second in a
 *  Durable Object (where requests interleave): a runaway loop stops here,
 *  long before the company's daily file limits (files.ts). */
export const FILE_OPS_PER_REQUEST = 100;
/** Rows an object may write per second (a sliding second, in the write
 *  guard: past it, writes throw "slow down"), and the rows written after
 *  which an object reports at once (not waiting for its answer): rows
 *  written are the most expensive thing an object does ($1 a million). */
export const ROWS_PER_SECOND = 50_000;
export const ROWS_REPORT_AT = 50_000;
/** Internal operation header (request from the DO to the app). */
export const OP_HEADER = "x-openpolsia-op";
/** On a visit to one of an app's users' own domains (app-user-domains.ts):
 *  "1", set by the edge after visitorRequest removed any a visitor sent.
 *  The helper (since r35) makes no session or sign-in link then. */
export const USERS_DOMAIN_HEADER = "x-openpolsia-users-domain";
/** Open Access (app-open-gate.ts): who calls an app with "open", as JSON
 *  {id, kind, paid, balance}, set by the edge only (a visitor's is removed);
 *  the helper's getCaller (since r42) reads it */
export const CALLER_HEADER = "x-openpolsia-caller";
/** The first runtime whose helper honours USERS_DOMAIN_HEADER: "domains":
 *  true needs it (apps.ts) */
export const DOMAINS_MIN_RUNTIME = "r35";
/** Response header with the app's console lines since its last response
 *  (JSON, URI-encoded; see app-logs.ts). Set by the wrapper only. */
export const LOG_HEADER = "x-openpolsia-log";
/** Response header of the wrapper's 500 when the app threw: the error with
 *  its stack (URI-encoded). The DO turns it back into the error. */
export const EXC_HEADER = "x-openpolsia-exception";
/** On a preview's request: say where the time goes; on the wrapper's answer:
 *  the numbers (TIMING_JS, app-timing.ts). Never reaches a visitor. */
export const TIMING_HEADER = "x-openpolsia-timing";
/** Response header an app sets when it stored a new sign-up (see handleSignup). */
export const SIGNUP_HEADER = "x-openpolsia-signup";

export const QUERY_MAX_ROWS = 200;
export const QUERY_MAX_BYTES = 64 * 1024;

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

/** Internal operation: run the app's scheduled handler for one cron
 *  (app-crons.ts, run by its runner in app-cron-runner.ts). */
export const SCHEDULED_OP = "scheduled";

/** Internal operation: one email for the app's email handler (the app action
 *  of setMailRoute, email/app-email.ts). The body: one line of JSON (from,
 *  to, headers, timeoutMs), then the message as it came (MIME). With probe in
 *  the JSON: only whether there is a handler. */
export const EMAIL_OP = "email";
/** The first runtime that has it: an older one would take the operation for
 *  a visit, so nothing is sent there (apps.ts deliverEmail) */
export const EMAIL_MIN_RUNTIME = "r40";

/** The first runtime whose env.ASSETS answers a 304 when the request has the
 *  file's ETag (app-assets.ts): an app on an older one may take only ok
 *  answers as files (if (res.ok) return res), so it gets the file */
export const ASSETS_304_MIN_RUNTIME = "r41";

/** Internal operations of app scripts (OP_HEADER values; see apps.ts
 *  runScript and app-scripts.ts). */
export const SCRIPT_OP = "script";
export const RESTORE_OP = "restore";

/** Internal operations of a move to another company (OP_HEADER values; see
 *  app-move.ts): "export" reads one page of an object's data (reads only,
 *  so it also works while the object is frozen read-only), "import" writes
 *  one page into the new object, "counts" says what the object holds (the
 *  check after the copy). */
export const MOVE_EXPORT_OP = "export";
export const MOVE_IMPORT_OP = "import";
export const MOVE_COUNTS_OP = "counts";

/** The header with which an AppHost tells its facet which object it is (its
 *  name; the class is known): for alarms, set before the name is known,
 *  and the next request's identity. */
export const OBJECT_HEADER = "x-openpolsia-object";
/** The header with which env.OBJECTS' stub says which object a fetch is for
 *  (AppObjects.fetch, app-host.ts); never reaches the object. */
export const OBJECT_TARGET_HEADER = "x-openpolsia-object-target";
/** How the AppHost lets an object write now: "" (normally), "full" (the
 *  company's objects are over their total: only deleting data), "ro"
 *  (read-only: an object besides App "main" on the free plan), "moving" (read-only
 *  while the app moves to another company). */
export const OBJECT_MODE_HEADER = "x-openpolsia-mode";

/** The internal Durable Object class of KV namespaces: one object per
 *  namespace (named by its binding), an AppHost each like any object of
 *  the app, so its requests, rows, storage and limits are the app's. */
export const KV_CLASS = "__KV";

/** Cloudflare's KV limits (https://developers.cloudflare.com/kv/platform/limits/):
 *  a key 512 bytes, a value 25 MiB, metadata 1,024 bytes (as JSON), an
 *  expiration at least 60 s ahead, 1,000 keys per list and 100 per bulk
 *  get. A value over `chunk` bytes is stored in pieces (a row of SQLite in
 *  a Durable Object holds at most 2 MB). */
export const KV_LIMITS = { keyBytes: 512, valueBytes: 25 * 1024 * 1024, metadataBytes: 1024, minTtlSeconds: 60, listKeys: 1000, bulkKeys: 100, chunk: 1_000_000 } as const;

/** The internal Durable Object class of D1 databases: one object per
 *  binding (named by it), with its own SQLite database, an AppHost each
 *  like any object of the app, so its requests, rows, storage (billed per
 *  MB-day), limits (APP_OBJECT_LIMITS: 10 GB on the paid plan, as D1),
 *  write guard, import marks and budget stop are the app's. One primary,
 *  no read replicas (research/d1-replicas.md is the plan for those). */
export const D1_CLASS = "__D1";

/** The internal Durable Object class of queues: a queue is one object
 *  (named by the queue's name) or, under load, more (its shards: "jobs",
 *  "jobs#1", "jobs#2", ...), an AppHost each like any object of the app, so
 *  their requests, rows, storage, limits, alarms and budget stop are the
 *  app's. */
export const QUEUE_CLASS = "__Queue";

/** Cloudflare's Queues limits and defaults
 *  (https://developers.cloudflare.com/queues/platform/limits/): a message
 *  128 KB, sendBatch 100 messages and 256 KB, a delay up to 12 hours, a
 *  message kept 4 days; max_batch_size 10 (at most 100), max_batch_timeout
 *  5 s (at most 60), max_retries 3 (at most 100). Here also: one delivery
 *  at a time per queue object (shard), at most `rounds` batches and
 *  `runMs` per alarm, `handlerMs` for one batch's handler with its
 *  waitUntil work (Cloudflare allows 15 minutes of wall time; 5 keeps an
 *  alarm, with its 30 s of rounds before it, well inside the alarm's own
 *  15), `busyRetryMs` when an alarm finds a delivery still running,
 *  `noHandlerMs` between tries while the code has no queue handler,
 *  `deadLetterWaitMs` when the dead-letter queue can't take messages now,
 *  and `perApp` queues per app. Shards (QUEUE_STORE_JS): at most
 *  `defaultShards` objects per queue, or max_concurrency up to
 *  `maxShards` (each busy shard holds one of the company's 200 busy
 *  objects, apps.ts BUSY_OBJECTS_MAX), and no growth while fewer than
 *  `leaseReserve` of those are free; producers keep a queue's width
 *  `widthCacheMs`; a shard is behind when 2 batches are ready or its
 *  oldest ready message waited `lagMs` past its batch timeout, and says
 *  so to the first object at most every `reportGapMs`, with what it
 *  measured; the width goes straight to what the inflow needs (each
 *  object at its measured rate, `growHeadroom` to spare, the reporter's
 *  backlog drained within `drainMs`, counting its ready messages up to
 *  `backlogCountMax`; r28: before, it doubled) at most
 *  every `growGapMs`, and halves after `shrinkAfterMs` with no shard
 *  behind. An object out of subrequests delivers nothing more until it
 *  restarts (AppHost restarts it once idle and sets its alarm). */
export const QUEUE_LIMITS = {
  messageBytes: 128_000,
  batchMessages: 100,
  batchBytes: 256_000,
  maxDelaySeconds: 43_200,
  retentionMs: 4 * 86_400_000,
  defaultBatchSize: 10,
  maxBatchSize: 100,
  defaultBatchTimeout: 5,
  maxBatchTimeout: 60,
  defaultRetries: 3,
  maxRetries: 100,
  rounds: 10,
  runMs: 30_000,
  noHandlerMs: 3_600_000,
  deadLetterWaitMs: 300_000,
  handlerMs: 300_000,
  busyRetryMs: 60_000,
  perApp: 20,
  maxConcurrency: 250,
  defaultShards: 8,
  maxShards: 32,
  leaseReserve: 50,
  widthCacheMs: 10_000,
  lagMs: 5_000,
  behindMs: 1_000,
  reportGapMs: 5_000,
  growGapMs: 10_000,
  growHeadroom: 1.25,
  drainMs: 20_000,
  backoffMaxS: 60,
  backlogCountMax: 100_000,
  shrinkAfterMs: 180_000
} as const;

/** The classes a worker app's index.js exports (class X, export { X, Y as
 *  Z }): each may be a Durable Object class (env.OBJECTS.X, an AppHost
 *  each). A static look at the code. A name in an export list whose local
 *  binding can't be subclassed (async function f, function* f, an arrow
 *  function) is left out: a helper exported next to the classes (esbuild's
 *  `export { MyDO, worker_default as default, handleManagement }`), which
 *  Cloudflare ignores; the wrapper extends every name it gets, and those
 *  are no constructors (every request failed). A plain function f stays:
 *  a class compiled to older JavaScript (TypeScript's ES5 output, Babel's)
 *  is one, and wrapping a helper costs nothing. Any other name that isn't
 *  a class at run time is left alone by the wrapper. */
export function exportedClasses(indexJs: string): string[] {
  const out = new Set<string>();
  for (const m of indexJs.matchAll(/\bexport\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) out.add(m[1]);
  for (const m of indexJs.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)/g)) {
    for (const part of m[1].split(",")) {
      const p = part.trim().split(/\s+as\s+/);
      const local = (p[0] || "").trim();
      const name = (p[1] || p[0] || "").trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && name !== "default" && (declaredAsClass(indexJs, local) || !declaredUnsubclassable(indexJs, local))) out.add(name);
    }
  }
  return [...out].filter((n) => n !== "default").sort();
}

/** A module declares `name` as a class: class name, or name = class (a
 *  function of that name in an inner scope of a bundle doesn't hide it). */
function declaredAsClass(src: string, name: string): boolean {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return false;
  const n = name.replace(/\$/g, "\\$");
  return new RegExp(`\\bclass\\s+${n}(?![A-Za-z0-9_$])|(?<![A-Za-z0-9_$.])${n}\\s*=\\s*class\\b`).test(src);
}

/** A module declares `name` as something `class extends` refuses: async
 *  function name(, function* name(, or const/let/var name = an async
 *  function, a generator or an arrow function (an arrow that is called at
 *  once, (() => class {})(), is no arrow: its result may be a class). */
function declaredUnsubclassable(src: string, name: string): boolean {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || name === "default") return false;
  const n = name.replace(/\$/g, "\\$");
  const id = "[A-Za-z_$][A-Za-z0-9_$]*";
  return (
    new RegExp(`\\basync\\s+function\\s*\\*?\\s*${n}\\s*\\(`).test(src) ||
    new RegExp(`\\bfunction\\s*\\*\\s*${n}\\s*\\(`).test(src) ||
    new RegExp(`\\b(const|let|var)\\s+${n}\\s*=\\s*(async\\s+function\\b|function\\s*\\*|(async\\s*)?\\([^()]*\\)\\s*=>|(async\\s+)?${id}\\s*=>)`).test(src)
  );
}

/** A module declares `name` as a function: function name(, async function
 *  name(, function* name(, or const/let/var name = a function or an arrow
 *  function. A static look, as the checks here. */
function declaredAsFunction(src: string, name: string): boolean {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || name === "default") return false;
  const n = name.replace(/\$/g, "\\$");
  return (
    new RegExp(`\\b(async\\s+)?function\\s*\\*?\\s*${n}\\s*\\(`).test(src) ||
    new RegExp(`\\b(const|let|var)\\s+${n}\\s*=\\s*(async\\s+)?(function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\\s*=>)`).test(src)
  );
}

/** The names a module's export lists give as default, each with its local
 *  name: `export { worker_default as default }` (what esbuild and wrangler
 *  bundles emit) gives "worker_default"; `export { default } from "./x"`
 *  gives "default" (re-exported: no local name). */
function defaultExportLocals(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\bexport\s*\{([^}]*)\}(\s*from\b)?/g)) {
    for (const part of m[1].split(",")) {
      const p = part.trim().split(/\s+as\s+/);
      const exported = (p[1] ?? p[0] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
      if (exported === "default") out.push(m[2] ? "default" : (p[0] || "").trim());
    }
  }
  return out;
}

/** A module with a default export: `export default ...`, or an export list
 *  that names one (`export { app as default }`, `export { default } from`). */
export function hasDefaultExport(src: string): boolean {
  return /\bexport\s+default\b/.test(src) || defaultExportLocals(src).length > 0;
}

/** A module whose default export is a function (an app script):
 *  `export default async function`, or `export { run as default }` where run
 *  is declared as a function (function run, const run = (...) => or
 *  function). A static look, as the other checks here. */
export function exportsDefaultFunction(src: string): boolean {
  if (/\bexport\s+default\s+(async\s+)?function\b/.test(src)) return true;
  return defaultExportLocals(src).some((name) => declaredAsFunction(src, name));
}

/** A .js file that is server code (it uses import or export), not a
 *  browser script: serveFiles never serves it. */
export function isServerModule(path: string, content: string): boolean {
  if (path === "index.js") return true;
  // TypeScript sources and the modules built from them and from npm
  // packages (app-build.ts)
  if (/\.(m?ts|tsx|jsx)$/i.test(path) || path.startsWith("__openpolsia/")) return true;
  return /\.m?js$/i.test(path) && /^\s*(import|export)\b/m.test(content);
}

/** An app's settings for OpenPolsia (which secrets it gets, see apps.ts):
 *  read at deploy and run time, never served to visitors. It may also be
 *  named firmkit.json (same content, same rules); an app has one of the
 *  two (deployApp refuses both). */
export const APP_SETTINGS_FILE = "openpolsia.json";
export const APP_SETTINGS_FILES: readonly string[] = [APP_SETTINGS_FILE, "firmkit.json"];

/** The settings file among an app's files, by `get` (a path's content or
 *  row): its name and value, openpolsia.json first, or undefined. Every
 *  reader of the settings goes through this, so both names work. */
export function findSettingsFile<T>(get: (path: string) => T | undefined): { name: string; value: T } | undefined {
  for (const name of APP_SETTINGS_FILES) {
    const value = get(name);
    if (value !== undefined) return { name, value };
  }
  return undefined;
}

/** A file that is never served as a file: the settings file, and a worker
 *  repo's own files at the folder's root (wrangler's config, its .dev.vars
 *  and .env files with keys, package.json, tsconfig.json). */
export const isPrivateFile = (path: string) =>
  APP_SETTINGS_FILES.includes(path) || /^(\.dev\.vars.*|\.env(\..*)?|wrangler\.(toml|jsonc?)|package(-lock)?\.json|tsconfig\.json)$/.test(path);

/** Files serveFiles may serve: everything except server modules, the
 *  settings file and base64 files (images, fonts, PDFs, audio: the DO
 *  serves them itself, before the app runs). */
export function servableFiles(files: { path: string; content: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) if (!isBase64Path(f.path) && !isServerModule(f.path, f.content) && !isPrivateFile(f.path)) out[f.path] = f.content;
  return out;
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
