// App scripts: how the AI changes the data in an app's database safely,
// Railway-style: test on the preview, then run the same thing on
// production.
//
//   apps/<app>/scripts/<name>.sql   one or more SQL statements
//   apps/<app>/scripts/<name>.js    export default async function (db, env)
//                                   (db is the app's this.ctx.storage.sql,
//                                   env its secrets per openpolsia.json)
//
// Scripts are documents like the app's other files, but they are never
// deployed (so never served and never run on deploy): runAppScript reads
// the current content and runs it in the app's database facet, in one
// transaction, with the app's normal limits (CompanyApps.runScript in
// apps.ts; the code that runs inside the facet is SCRIPT_OPS_JS in
// app-runtime.ts). A JS script runs in a sandbox made of the deployed
// version plus the script module, started as the same facet, so it sees
// the same database; the next normal request restarts the facet with the
// normal sandbox.
//
// A JS script's sandbox is aborted when it finishes (stray timers can't
// write after the commit) and when it passes SCRIPT_LIMITS.timeoutMs (the
// transaction rolls back; while it runs, other requests to the facet wait).
// Its env holds only the app's secrets (strings): bindings such as file
// storage aren't part of the transaction and couldn't be undone.
//
// Preview first: a production run needs a successful preview run, within
// PROOF_DAYS, of the same proof (proofHash: kind, path and content, and for
// JS also the app version it imports from). Every run is recorded
// (app_script_run). Undo: a production run first makes a restore point
// inside the app's database (copies of its tables, up to
// BACKUP_LIMITS.maxBytes of data, the newest BACKUP_LIMITS.keep kept for
// BACKUP_LIMITS.maxAgeDays); the script may not touch restore points (they
// are checked after it, in the same transaction); restoreAppDb asks the
// founder (a card) to put it back. Without a restore point (too much data)
// a production run needs a founder card (APP_SCRIPT_NO_UNDO_ACTION) for
// that exact proof. Not in a restore point: the runtime's own _cf_* tables
// (e.g. _cf_KV, the KV API) and the implicit rowid of tables without an
// INTEGER PRIMARY KEY (rows come back with new rowids). Durable Object
// point-in-time recovery isn't used: it is documented for a whole Durable
// Object, not for one facet's database, and the company DO's own data must
// never be rolled back with an app's.
//
// Its imports (encode.ts, app-runtime.ts) import nothing but types, so the
// tests can run it in Node.
import { sha256Hex } from "../../platform/encode";
import { exportsDefaultFunction } from "./app-runtime";

export const SCRIPT_LIMITS = {
  /** Size of one script file */
  maxBytes: 100 * 1024,
  /** Statements in one SQL script */
  maxStatements: 500,
  /** Wall time the DO waits for a run */
  timeoutMs: 30_000,
  /** Console output kept with a run (characters) */
  outputChars: 8_000,
  /** Runs kept per app */
  keepRuns: 200,
  /** Rows of the last statement returned to the AI */
  resultRows: 20
} as const;

/** A preview run proves a script for production this long. */
export const PROOF_DAYS = 7;

export const BACKUP_LIMITS = {
  /** Data (sum of column sizes in bytes) a restore point may hold */
  maxBytes: 8 * 1024 * 1024,
  /** Restore points kept per database (the newest) */
  keep: 2,
  maxAgeDays: 7
} as const;

export const APP_SCRIPT_RUN_SQL = `
  CREATE TABLE IF NOT EXISTS app_script_run (
    id TEXT PRIMARY KEY,
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    ok INTEGER,
    error TEXT,
    rows_changed INTEGER,
    output TEXT,
    who TEXT,
    backup_id TEXT,
    restored_at TEXT,
    proof TEXT,
    approval_card TEXT
  );
  CREATE INDEX IF NOT EXISTS app_script_run_by_app ON app_script_run (app, started_at);
`;

/** "scripts/<name>.sql|js" from what the AI gives ("fix.sql",
 *  "scripts/fix.sql", "apps/<app>/scripts/fix.sql"), or an error. */
export function scriptPath(raw: unknown, folder: string): { path: string; kind: "sql" | "js" } | { error: string } {
  let p = String(raw ?? "").trim().replace(/^\/+/, "");
  if (p.startsWith(folder + "/")) p = p.slice(folder.length + 1);
  if (!p.includes("/")) p = "scripts/" + p;
  const m = p.match(/^scripts\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})\.(sql|js)$/);
  if (!m || m[1].includes("..")) {
    return { error: `script must be a file in ${folder}/scripts/, like "scripts/fix-emails.sql" or "scripts/backfill.js" (letters, digits, - _ .).` };
  }
  return { path: p, kind: m[2] as "sql" | "js" };
}

/** A file under scripts/ that is an app script (never deployed), not a
 *  browser file: every .sql,
 *  and a .js with `export default ... function` or a bundler's
 *  `export { run as default }` of a function (a browser script has no
 *  default export function). */
export function isScriptContent(path: string, content: string): boolean {
  if (!/^scripts\/[^/]+\.(sql|js)$/i.test(path)) return false;
  if (/\.sql$/i.test(path)) return true;
  return exportsDefaultFunction(content);
}

/**
 * A SQL script split into statements: at ";" outside quotes ('', "", ``,
 * []) and comments (-- and slash-star). A CREATE TRIGGER statement runs
 * up to its END. Statements that are only comments or blanks are dropped.
 */
export function splitSql(src: string): string[] {
  const out: string[] = [];
  let cur = "";
  const push = () => {
    const bare = cur.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (bare) out.push(cur.trim());
    cur = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "-" && src[i + 1] === "-") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      cur += src.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      cur += src.slice(i, stop);
      i = stop - 1;
      continue;
    }
    const close = ch === "'" ? "'" : ch === '"' ? '"' : ch === "`" ? "`" : ch === "[" ? "]" : null;
    if (close) {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === close) {
          if (close !== "]" && src[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      cur += src.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === ";") {
      const bare = cur.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
      // A trigger body has ";" inside: it ends at the END that closes its
      // BEGIN (a CASE ... END inside doesn't)
      if (/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(bare) && triggerOpen(bare)) {
        cur += ch;
        continue;
      }
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

/** Statements a script may not have: transactions are OpenPolsia's (the
 *  whole script is one), and the database can't be attached or vacuumed. */
export function forbiddenStatement(statements: string[]): string | null {
  for (const s of statements) {
    const bare = s.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
    const m = bare.match(/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|ATTACH|DETACH|VACUUM)\b/i);
    if (m) return `${m[1].toUpperCase()} isn't allowed in a script: the whole script already runs as one transaction (an error rolls it all back).`;
  }
  return null;
}

/** SHA-256 of a script's content (hex, 32 characters): what a preview run
 *  proves for production. */
export async function scriptHash(content: string): Promise<string> {
  return (await sha256Hex(content)).slice(0, 32);
}

/** What a successful preview run proves for production: the kind, path and
 *  content, and for a JS script the app version it can import from (its
 *  deployed hash), since that code runs too. */
export function proofHash(kind: "sql" | "js", path: string, content: string, versionHash: string, object?: string | null): Promise<string> {
  // The object it ran on ("Class/name"); App "main" adds nothing, so proofs
  // made before objects existed still count
  return scriptHash(`${kind}\u0000${path}\u0000${kind === "js" ? versionHash : ""}\u0000${content}${object && object !== "App/main" ? `\u0000${object}` : ""}`);
}

/** A CREATE TRIGGER statement so far still has an open BEGIN (or none yet):
 *  BEGIN and CASE open, END closes, outside quotes and comments. */
function triggerOpen(bare: string): boolean {
  const words = bare.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, " ");
  let depth = 0;
  let begun = false;
  for (const m of words.matchAll(/\b(BEGIN|CASE|END)\b/gi)) {
    const w = m[1].toUpperCase();
    if (w === "BEGIN") begun = true;
    depth += w === "END" ? -1 : 1;
  }
  return !begun || depth > 0;
}

export interface ScriptRunRow {
  id: string;
  app: string;
  env: "preview" | "production";
  path: string;
  hash: string;
  started_at: string;
  finished_at: string | null;
  ok: number | null;
  error: string | null;
  rows_changed: number | null;
  output: string | null;
  who: string | null;
  backup_id: string | null;
  restored_at: string | null;
  proof: string | null;
  approval_card: string | null;
}

/** A run as the AI and the dashboard see it (no output: that is untrusted
 *  app text, shown only where it is wrapped). */
export function runView(r: ScriptRunRow, now = Date.now()) {
  // A run without an outcome long after it started: the DO restarted
  // during it (the transaction either committed or not; check the data)
  const stuck = r.ok === null && Date.parse(r.started_at) < now - SCRIPT_LIMITS.timeoutMs - 5 * 60_000;
  return {
    id: r.id,
    env: r.env,
    script: r.path,
    hash: r.hash.slice(0, 12),
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    status: r.ok === null ? (stuck ? "unknown" : "running") : r.ok ? "ok" : "failed",
    rowsChanged: r.rows_changed,
    error: r.error,
    by: r.who,
    restorePoint: !!r.backup_id,
    restoredAt: r.restored_at
  };
}
