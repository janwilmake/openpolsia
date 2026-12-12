// App logs: what `wrangler tail` shows for a worker, kept per app and
// environment in the company DO, so the AI (appLogs) and the founder (the
// Logs fold on the app card) can see why an app fails.
//
// How a line travels: the wrapper module in front of every worker app
// (app-runtime.ts) patches console.* inside the app's own sandbox and keeps
// the lines in memory there; it hands them to whoever called it (the edge
// worker, or the company DO for apps with a database, testApp, crons and
// scripts) with the next response it returns, in the LOG_HEADER response
// header (JSON, URI-encoded, at most ~16 KB per response; the rest waits for
// the next response). An uncaught exception becomes a 500 response with
// EXC_HEADER, which the caller turns back into the error it always was
// (same 500 page, lastError). runCaptured (app-serve.ts) strips both
// headers and adds one request line (method, path with query values
// masked, status, duration). At the edge (app-edge.ts) the lines wait in a
// batch per company and reach the DO every few seconds (edgeReport); the DO
// masks secret values and puts them in an AppLogBuffer, written at once or,
// for a busy company, together (write-pace.ts). Lines are attributed to the app
// and environment that was called, never to what the sandbox claims: an
// app can only write its own lines.
//
// Storage: app_log_chunk in the company DO, a ring buffer per app and
// environment of about APP_LOG_LIMITS.linesPerEnv lines or bytesPerEnv bytes
// (whichever comes first), in chunks of lines, and nothing older than
// retentionDays.
//
// Everything stored here is app output (it can contain what visitors sent):
// escape it when rendering, wrap it as untrusted for the AI.
//
// This file has no imports, so scripts/app-logs-test.ts can run it in Node.

export const APP_LOG_LIMITS = {
  /** Ring buffer per app and environment: lines ... */
  linesPerEnv: 1000,
  /** ... or bytes (text plus a small overhead per line), whichever first */
  bytesPerEnv: 512 * 1024,
  /** A chunk (one row) holds this many lines or bytes at most */
  chunkLines: 100,
  chunkBytes: 64 * 1024,
  /** One console line (characters), cut in the sandbox and again here */
  lineChars: 2000,
  /** Lines taken from one response (the wrapper sends at most ~16 KB) */
  linesPerResponse: 100,
  /** LOG_HEADER / EXC_HEADER read at most (the wrapper's 16 KB cap runs in
   *  the app's sandbox, so the DO checks again before decoding) */
  maxHeaderChars: 24 * 1024,
  /** Lines older than this are deleted (once a day) */
  retentionDays: 7,
  /** Lines held in memory before they are written at once */
  flushLines: 200,
  /** Lines kept in memory at most if writing keeps failing */
  maxBuffered: 5_000
} as const;

/** Console levels an app can produce, plus "exception" (uncaught, with its
 *  stack) and "request" (one line per request, made by the DO only). */
export type AppLogLevel = "debug" | "log" | "info" | "warn" | "error" | "exception" | "request";
const APP_LEVELS = new Set(["debug", "log", "info", "warn", "error", "exception"]);

export interface AppLogLine {
  app: string;
  env: "preview" | "production";
  /** ms */
  at: number;
  level: AppLogLevel;
  text: string;
  /** Request lines: the status the visitor got */
  status?: number | null;
}

/** Lines in chunks (a JSON list of StoredLine), not a row each: a row and
 *  its index cost the platform more than the visit it was about. No index:
 *  a company has few chunks, and reading is nearly free. */
export const APP_LOG_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS app_log_chunk (
    id INTEGER PRIMARY KEY,
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    last_at INTEGER NOT NULL,
    n INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    lines TEXT NOT NULL
  );
`;

/** The part of the DO's SqlStorage used here (also a Node shim in tests). */
export interface LogSql {
  exec(query: string, ...bindings: any[]): Iterable<any> & { toArray(): any[] };
}

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** A line cut to the limit (no lone half of a surrogate pair at the cut). */
export function capLine(text: string, max: number = APP_LOG_LIMITS.lineChars): string {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  let cut = s.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}... (${s.length} characters)`;
}

/**
 * The lines an app sandbox sent in LOG_HEADER, checked again: at most
 * linesPerResponse lines, known levels only ("request" can't come from an
 * app), text cut, times near now. Never throws; garbage gives [].
 */
export function parseLogHeader(value: string | null | undefined, now = Date.now()): { at: number; level: AppLogLevel; text: string }[] {
  if (!value) return [];
  // Checked before anything is decoded: the sandbox may ignore its own cap
  if (value.length > APP_LOG_LIMITS.maxHeaderChars) {
    return [{ at: now, level: "warn", text: `(log lines from the app were dropped: ${value.length} characters in one response, at most ${APP_LOG_LIMITS.maxHeaderChars})` }];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(decodeURIComponent(value));
  } catch {
    return [{ at: now, level: "warn", text: "(log lines from the app could not be read)" }];
  }
  if (!Array.isArray(raw)) return [];
  const out: { at: number; level: AppLogLevel; text: string }[] = [];
  for (const x of raw.slice(0, APP_LOG_LIMITS.linesPerResponse)) {
    if (!x || typeof x !== "object") continue;
    const level = APP_LEVELS.has((x as any).l) ? ((x as any).l as AppLogLevel) : "log";
    const m = (x as any).m;
    if (typeof m !== "string") continue;
    let at = Number((x as any).t);
    // Lines are sent within the request (or the next one); anything else is now
    if (!Number.isFinite(at) || at > now + 60_000 || at < now - 24 * 3600_000) at = now;
    // The sandbox already cut it (and said how long it was): room for that note
    out.push({ at, level, text: capLine(m, APP_LOG_LIMITS.lineChars + 64) });
  }
  if (raw.length > APP_LOG_LIMITS.linesPerResponse) {
    out.push({ at: now, level: "warn", text: `(${raw.length - APP_LOG_LIMITS.linesPerResponse} more log lines in this response were dropped)` });
  }
  return out;
}

/** Text of an exception the wrapper sent in EXC_HEADER (URI-encoded), read
 *  up to maxHeaderChars (a longer header is cut before decoding, at a
 *  whole escape, and says so). */
export function decodeHeaderText(value: string): string {
  let v = value;
  let note = "";
  if (v.length > APP_LOG_LIMITS.maxHeaderChars) {
    v = v.slice(0, APP_LOG_LIMITS.maxHeaderChars).replace(/%[0-9A-Fa-f]?$/, "");
    note = `... (${value.length} characters)`;
  }
  let text: string;
  try {
    text = decodeURIComponent(v);
  } catch {
    // A cut inside a multi-byte character: drop trailing escapes until it
    // decodes (anything else that doesn't decode stays as it came)
    text = v;
    for (let i = 0; note && i < 4 && /%[0-9A-Fa-f]{2}$/.test(v); i++) {
      v = v.slice(0, -3);
      try {
        text = decodeURIComponent(v);
        break;
      } catch {}
    }
  }
  return capLine(text, 8000) + note;
}

/** The markers that say a line was cut ("... (N characters)" here and in the
 *  sandbox, and the wrapper's "... (cut: too long for one response)"). */
const CUT_MARKER = /\.\.\. \((?:\d+ characters|cut: too long for one response)\)/g;

/**
 * A secret value cut in half by a line limit: the part right before a cut
 * marker that is the start (4+ characters) of one of `values` is masked,
 * since the whole value is no longer there for the usual masking to find.
 */
export function maskCutSecrets(text: string, values: string[]): string {
  const vals = values.filter((v) => v && v.length > 4);
  if (!vals.length || !CUT_MARKER.test(text)) return text;
  CUT_MARKER.lastIndex = 0;
  return text.replace(
    /([\s\S]*?)(\.\.\. \((?:\d+ characters|cut: too long for one response)\))/g,
    (_m: string, head: string, marker: string) => {
      for (const v of vals) {
        for (let n = Math.min(v.length - 1, head.length); n >= 4; n--) {
          if (head.endsWith(v.slice(0, n))) return head.slice(0, -n) + "[secret]" + marker;
        }
      }
      return head + marker;
    }
  );
}

const MASK = "[masked]";
/** Well-known API key and token shapes. */
const TOKEN_PATTERNS: RegExp[] = [
  /\b[spr]k_(?:live|test)_[A-Za-z0-9]{8,}/g, // Stripe
  /\bopsk_(?:live|test)_[A-Za-z0-9]{8,}/g, // OpenPolsia's Stripe keys (stripe-apps.ts)
  /\bwhsec_[A-Za-z0-9]{8,}/g, // webhook signing secrets
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, // Anthropic, OpenAI
  /\bre_[A-Za-z0-9_]{16,}/g, // Resend
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google
  /\bart_v1_[A-Za-z0-9_]{8,}/g, // Artifacts (repos)
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g // JWT
];

/**
 * Obvious secrets in text masked: well-known key formats, the value after
 * "Bearer"/"Basic", and values of key=value / "key": "value" pairs whose key
 * names a secret (api_key, token, password, secret, authorization, ...).
 * The company's own secret values are masked separately (secrets.ts).
 */
export function maskObviousSecrets(text: string): string {
  let s = String(text ?? "");
  for (const re of TOKEN_PATTERNS) s = s.replace(re, MASK);
  // A cookie header (request or response): every value in it
  s = s.replace(/((?:set-)?cookie["']?\s*[:=]\s*["']?)([^\n"'\]}]+)/gi, (_m, k: string, v: string) => (v.startsWith("[masked") ? k + v : k + MASK));
  s = s.replace(
    /((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|session[_-]?id|session[_-]?token|sessionid|session|sid|token|secret|password|passwd|pwd|authorization|x-api-key)["']?\s*[:=]\s*["']?)((?:(?:Bearer|Basic|Token)\s+)?[^\s"'&,;}]{4,})/gi,
    (_m, k: string, v: string) => (v.startsWith("[masked") ? k + v : k + MASK)
  );
  s = s.replace(/\b(Bearer|Basic|Token)\s+(?!\[masked)[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`);
  return s;
}

/** A path segment that looks like a token or key rather than a page: long,
 *  with letters and digits mixed, or a long hex string. */
function tokenLike(segment: string): boolean {
  let s = segment;
  try {
    s = decodeURIComponent(segment);
  } catch {}
  if (/^[0-9a-f]{32,}$/i.test(s)) return true;
  return s.length >= 24 && /^[A-Za-z0-9._~+=-]+$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s) && !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(s);
}

/** A request URL for a log line: the path (at most 200 characters, token-like
 *  segments masked) and the query's names with their values masked
 *  (?email=…&ref=…). */
export function logPath(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "/";
  }
  let path = (u.pathname || "/")
    .split("/")
    .map((seg) => (seg && tokenLike(seg) ? "[masked]" : seg))
    .join("/");
  if (path.length > 200) path = path.slice(0, 199) + "…";
  const names: string[] = [];
  for (const k of u.searchParams.keys()) if (names.length < 10) names.push(k.slice(0, 40));
  return names.length ? `${path}?${names.map((k) => `${k}=…`).join("&")}` : path;
}

/** The request line: "GET /path?q=… 200 12ms". */
export function requestLogText(method: string, url: string, status: number, ms: number): string {
  return `${String(method || "GET").toUpperCase().slice(0, 10)} ${logPath(url)} ${status || "-"} ${Math.max(0, Math.round(ms))}ms`;
}

const SEP = "\u0001";
const LINE_OVERHEAD = 48;

type StoredLine = [at: number, level: AppLogLevel, status: number | null, text: string];
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** app_log, one row per line, from before 12 December 2026: its lines are
 *  read until they are past retentionDays, then the table goes. */
const hasOldTable = (sql: LogSql) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_log'").toArray().length > 0;

/**
 * Lines held in memory and written at once (flush): into the app
 * environment's newest chunk while it has room, so a flush writes one row
 * however many lines it has.
 */
export class AppLogBuffer {
  private lines: AppLogLine[] = [];
  private prunedDay = "";
  /** Lines dropped in memory because writing kept failing */
  dropped = 0;

  get size(): number {
    return this.lines.length;
  }

  add(line: AppLogLine) {
    this.lines.push(line);
    if (this.lines.length > APP_LOG_LIMITS.maxBuffered) {
      this.lines.shift();
      this.dropped++;
    }
  }

  /** Write everything buffered; returns how many lines were written. */
  flush(sql: LogSql, now = Date.now(), appExists?: (app: string) => boolean): number {
    const day = dayOf(now);
    if (this.prunedDay !== day) {
      const oldest = now - APP_LOG_LIMITS.retentionDays * 86400_000;
      sql.exec("DELETE FROM app_log_chunk WHERE last_at < ?", oldest);
      if (hasOldTable(sql)) {
        sql.exec("DELETE FROM app_log WHERE at < ?", oldest);
        if (!sql.exec("SELECT 1 FROM app_log LIMIT 1").toArray().length) sql.exec("DROP TABLE app_log");
      }
      this.prunedDay = day;
    }
    if (!this.lines.length) return 0;
    const lines = this.lines;
    this.lines = [];
    const groups = new Map<string, AppLogLine[]>();
    for (const l of lines) {
      const key = l.app + SEP + l.env;
      const g = groups.get(key);
      if (g) g.push(l);
      else groups.set(key, [l]);
    }
    for (const [key, g] of groups) {
      const [app, env] = key.split(SEP);
      // Lines that arrived late for an app that was deleted or renamed since
      // are dropped (they would outlive the app's cleared logs)
      if (!appExists || appExists(app)) this.write(sql, app, env, g.slice(-APP_LOG_LIMITS.linesPerEnv));
    }
    return lines.length;
  }

  private write(sql: LogSql, app: string, env: string, lines: AppLogLine[]) {
    const L = APP_LOG_LIMITS;
    const last = sql.exec("SELECT id, last_at, n, bytes FROM app_log_chunk WHERE app = ? AND env = ? ORDER BY id DESC LIMIT 1", app, env).toArray()[0] as { id: number; last_at: number; n: number; bytes: number } | undefined;
    let open = last && { ...last, lines: null as StoredLine[] | null };
    const save = () => {
      if (!open?.lines) return;
      const json = JSON.stringify(open.lines);
      if (open.id) sql.exec("UPDATE app_log_chunk SET last_at = ?, n = ?, bytes = ?, lines = ? WHERE id = ?", open.last_at, open.n, open.bytes, json, open.id);
      else sql.exec("INSERT INTO app_log_chunk (app, env, last_at, n, bytes, lines) VALUES (?, ?, ?, ?, ?, ?)", app, env, open.last_at, open.n, open.bytes, json);
    };
    for (const l of lines) {
      const at = Math.round(l.at);
      const text = capLine(l.text, L.lineChars + 64);
      const bytes = utf8(text) + LINE_OVERHEAD;
      // A chunk is of one day (the retention drops whole chunks)
      if (!open || open.n >= L.chunkLines || open.bytes + bytes > L.chunkBytes || dayOf(open.last_at) !== dayOf(at)) {
        save();
        open = { id: 0, last_at: at, n: 0, bytes: 0, lines: [] };
      }
      open.lines ??= JSON.parse(String((sql.exec("SELECT lines FROM app_log_chunk WHERE id = ?", open.id).toArray()[0] as any).lines)) as StoredLine[];
      open.lines.push([at, l.level, l.status ?? null, text]);
      open.n++;
      open.bytes += bytes;
      open.last_at = Math.max(open.last_at, at);
    }
    save();
    this.trim(sql, app, env);
  }

  /** The oldest chunks go while the newer ones have linesPerEnv lines, or
   *  all of them are over bytesPerEnv. */
  private trim(sql: LogSql, app: string, env: string) {
    const chunks = sql.exec("SELECT id, n, bytes FROM app_log_chunk WHERE app = ? AND env = ? ORDER BY id", app, env).toArray() as { id: number; n: number; bytes: number }[];
    let lines = chunks.reduce((n, c) => n + c.n, 0);
    let bytes = chunks.reduce((n, c) => n + c.bytes, 0);
    for (const c of chunks.slice(0, -1)) {
      if (lines - c.n < APP_LOG_LIMITS.linesPerEnv && bytes <= APP_LOG_LIMITS.bytesPerEnv) return;
      sql.exec("DELETE FROM app_log_chunk WHERE id = ?", c.id);
      lines -= c.n;
      bytes -= c.bytes;
    }
  }
}

/** Delete logs: of one app (both environments), or all. */
export function clearAppLogs(sql: LogSql, app?: string) {
  for (const table of ["app_log_chunk", ...(hasOldTable(sql) ? ["app_log"] : [])]) {
    if (app) sql.exec(`DELETE FROM ${table} WHERE app = ?`, app);
    else sql.exec(`DELETE FROM ${table}`);
  }
}

export interface AppLogQuery {
  app: string;
  env: "preview" | "production";
  /** ms: only lines at or after this time */
  since?: number;
  /** "error": exceptions, console.error and requests answered 5xx */
  level?: "all" | "error";
  limit?: number;
  /** Case-insensitive text to find */
  search?: string;
}

export interface AppLogRow {
  at: string;
  level: AppLogLevel;
  status: number | null;
  text: string;
}

/** Text as appLogs' search compares it: what the AI was shown (the level
 *  label, then the text as wrapUntrusted gives it: NFKC, so a masked query
 *  value's "…" reads "...", invisible characters gone), lowercased for any
 *  script, whitespace runs as one space (the padded label, line breaks). */
export function foldForSearch(text: string): string {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** An app environment's lines, newest first. */
function* storedLines(sql: LogSql, app: string, env: string): Generator<StoredLine> {
  for (const c of sql.exec("SELECT lines FROM app_log_chunk WHERE app = ? AND env = ? ORDER BY id DESC", app, env)) yield* (JSON.parse(String(c.lines)) as StoredLine[]).reverse();
  if (!hasOldTable(sql)) return;
  for (const r of sql.exec("SELECT at, level, status, text FROM app_log WHERE app = ? AND env = ? ORDER BY id DESC", app, env)) yield [Number(r.at), r.level, r.status ?? null, String(r.text)];
}

/** Lines of one app environment, newest first. */
export function readAppLogs(sql: LogSql, q: AppLogQuery): AppLogRow[] {
  const since = q.since !== undefined && Number.isFinite(q.since) ? Math.round(q.since) : -Infinity;
  const limit = Math.max(1, Math.min(200, Math.floor(Number(q.limit) || 50)));
  const search = foldForSearch(String(q.search ?? "").slice(0, 200));
  const rows: AppLogRow[] = [];
  for (const [at, level, status, text] of storedLines(sql, q.app, q.env)) {
    if (at < since) continue;
    if (q.level === "error" && level !== "error" && level !== "exception" && !(level === "request" && Number(status) >= 500)) continue;
    // Matched against the line as appLogs shows it (see foldForSearch)
    if (search && !foldForSearch(`${level} ${text}`).includes(search)) continue;
    rows.push({ at: new Date(at).toISOString(), level, status: status === null ? null : Number(status), text });
    if (rows.length >= limit) break;
  }
  return rows;
}

/** "since" as the AI gives it: an ISO time, or 15m / 2h / 1d ago. */
export function parseSince(since: unknown, now = Date.now()): number | undefined | { error: string } {
  if (since === undefined || since === null || since === "") return undefined;
  const s = String(since).trim();
  const rel = s.match(/^(\d{1,5})\s*(s|m|h|d)$/i);
  if (rel) return now - Number(rel[1]) * { s: 1000, m: 60_000, h: 3600_000, d: 86400_000 }[rel[2].toLowerCase() as "s" | "m" | "h" | "d"];
  const t = Date.parse(s);
  if (Number.isFinite(t)) return t;
  return { error: `since: give an ISO time (2026-11-30T10:00:00Z) or a span like 15m, 2h or 1d.` };
}

/** Lines as text, one per line, newest first, like a terminal tail. */
export function formatLogLines(rows: AppLogRow[]): string {
  // Continuation lines are indented: app output can't start a line that
  // looks like another entry (a forged REQUEST or EXCEPTION line)
  return rows.map((r) => `${r.at} ${r.level.toUpperCase().padEnd(9)} ${r.text.replace(/\r\n?|\n/g, "\n    | ")}`).join("\n");
}
