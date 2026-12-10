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
// masks secret values and puts them in an AppLogBuffer that is written
// every few seconds (no write per request). Lines are attributed to the app
// and environment that was called, never to what the sandbox claims: an
// app can only write its own lines.
//
// Storage: app_log in the company DO, a ring buffer per app and environment
// of at most APP_LOG_LIMITS.linesPerEnv lines or bytesPerEnv bytes
// (whichever comes first), and nothing older than retentionDays.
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
  /** How long lines wait in memory at most (while the DO stays awake) */
  flushMs: 5_000,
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

export const APP_LOG_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS app_log (
    id INTEGER PRIMARY KEY,
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    at INTEGER NOT NULL,
    level TEXT NOT NULL,
    status INTEGER,
    text TEXT NOT NULL,
    bytes INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS app_log_by_app ON app_log (app, env, id);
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

/**
 * Lines held in memory and written at once (flush). Keeps a running count
 * and size per app and environment (read from the table once per instance),
 * so the ring buffer is trimmed only when it is over a bound, reading only
 * the rows it deletes.
 */
export class AppLogBuffer {
  private lines: AppLogLine[] = [];
  private stats = new Map<string, { count: number; bytes: number }>();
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

  /** Forget the running counts (after lines were deleted elsewhere). */
  reset() {
    this.stats.clear();
  }

  /** Write everything buffered; returns how many lines were written. */
  flush(sql: LogSql, now = Date.now(), appExists?: (app: string) => boolean): number {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.prunedDay !== day) {
      sql.exec("DELETE FROM app_log WHERE at < ?", now - APP_LOG_LIMITS.retentionDays * 86400_000);
      this.prunedDay = day;
      this.stats.clear();
    }
    if (!this.lines.length) return 0;
    const lines = this.lines;
    this.lines = [];
    const touched = new Set<string>();
    // Lines that arrived late for an app that was deleted or renamed since
    // are dropped (they would outlive the app's cleared logs)
    const exists = new Map<string, boolean>();
    const keep = (app: string) => {
      if (!appExists) return true;
      if (!exists.has(app)) exists.set(app, appExists(app));
      return exists.get(app)!;
    };
    for (const l of lines) {
      if (!keep(l.app)) continue;
      const key = l.app + SEP + l.env;
      const st = this.stat(sql, l.app, l.env);
      const text = capLine(l.text, APP_LOG_LIMITS.lineChars + 64);
      const bytes = utf8(text) + LINE_OVERHEAD;
      sql.exec(
        "INSERT INTO app_log (app, env, at, level, status, text, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)",
        l.app,
        l.env,
        Math.round(l.at),
        l.level,
        l.status ?? null,
        text,
        bytes
      );
      st.count++;
      st.bytes += bytes;
      touched.add(key);
    }
    for (const key of touched) {
      const [app, env] = key.split(SEP);
      this.trim(sql, app, env);
    }
    return lines.length;
  }

  private stat(sql: LogSql, app: string, env: string) {
    const key = app + SEP + env;
    let st = this.stats.get(key);
    if (!st) {
      const r = sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM app_log WHERE app = ? AND env = ?", app, env).toArray()[0] as any;
      st = { count: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
      this.stats.set(key, st);
    }
    return st;
  }

  /** Delete the oldest lines of one app environment until both bounds hold. */
  private trim(sql: LogSql, app: string, env: string) {
    const st = this.stat(sql, app, env);
    const { linesPerEnv, bytesPerEnv } = APP_LOG_LIMITS;
    for (let round = 0; round < 20 && (st.count > linesPerEnv || st.bytes > bytesPerEnv); round++) {
      const need = Math.max(st.count - linesPerEnv, 1);
      const rows = sql
        .exec("SELECT id, bytes FROM app_log WHERE app = ? AND env = ? ORDER BY id ASC LIMIT ?", app, env, Math.min(Math.max(need, 100), 2000))
        .toArray() as { id: number; bytes: number }[];
      if (!rows.length) {
        st.count = 0;
        st.bytes = 0;
        return;
      }
      let cut = -1, count = st.count, bytes = st.bytes;
      for (const r of rows) {
        if (count <= linesPerEnv && bytes <= bytesPerEnv) break;
        cut = r.id;
        count--;
        bytes -= Number(r.bytes) || 0;
      }
      if (cut < 0) return;
      sql.exec("DELETE FROM app_log WHERE app = ? AND env = ? AND id <= ?", app, env, cut);
      st.count = count;
      st.bytes = bytes;
    }
  }
}

/** Delete logs: of one app (both environments), or all. */
export function clearAppLogs(sql: LogSql, app?: string) {
  if (app) sql.exec("DELETE FROM app_log WHERE app = ?", app);
  else sql.exec("DELETE FROM app_log");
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

/** Lines of one app environment, newest first. */
export function readAppLogs(sql: LogSql, q: AppLogQuery): AppLogRow[] {
  const where = ["app = ?", "env = ?"];
  const args: unknown[] = [q.app, q.env];
  if (q.since !== undefined && Number.isFinite(q.since)) {
    where.push("at >= ?");
    args.push(Math.round(q.since));
  }
  if (q.level === "error") where.push("(level IN ('error', 'exception') OR (level = 'request' AND status >= 500))");
  const limit = Math.max(1, Math.min(200, Math.floor(Number(q.limit) || 50)));
  const search = foldForSearch(String(q.search ?? "").slice(0, 200));
  let rows: any[];
  if (search) {
    // Matched in code against the line as appLogs shows it (see
    // foldForSearch), over the same lines as without search (at most
    // linesPerEnv per app environment), newest first until `limit` match
    rows = [];
    for (const r of sql.exec(`SELECT at, level, status, text FROM app_log WHERE ${where.join(" AND ")} ORDER BY id DESC`, ...args)) {
      if (!foldForSearch(`${r.level} ${r.text}`).includes(search)) continue;
      rows.push(r);
      if (rows.length >= limit) break;
    }
  } else {
    rows = sql.exec(`SELECT at, level, status, text FROM app_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args, limit).toArray();
  }
  return rows.map((r) => ({
    at: new Date(Number(r.at)).toISOString(),
    level: r.level as AppLogLevel,
    status: r.status === null || r.status === undefined ? null : Number(r.status),
    text: String(r.text)
  }));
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
