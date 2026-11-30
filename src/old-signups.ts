// One time: the sign-ups of the old built-in website form, out of the
// company's SQLite. Until 29 Nov 2026 the company subdomain had its own
// sign-up form that saved to the tables `lead` (id, email, name, message,
// page, created_at) and `signup_ip` (daily per-IP counters). Nothing reads
// or writes them any more; sign-ups now live in each app's own database.
//
// exportOldSignups() writes a company's `lead` rows as ONE normal document,
// "Sign-ups before 30 Nov 2026.csv" (numbered parts only when they don't fit
// in one document), then drops both tables, in one storage transaction: the
// tables never go without the document. A company without rows only gets
// the tables dropped. A second run finds nothing to do. Nobody is emailed.
// The CSV starts with a UTF-8 BOM (Excel). The document is marked as from
// outside (document_source), so the AI reads it wrapped as untrusted, like
// a download; without that table (or the document table) the export is
// refused and nothing changes.
//
// Runbook (after the deploy, once): POST /admin/api/export-old-signups
// {limit, after} is a dry run that lists per company the number of rows;
// {"confirm":"export", limit, after} writes and drops. Repeat with
// after = the returned next until it is null. Remove this file, the routes
// and the check in a later PR.
//
// No imports, so scripts/old-signups-test.ts can run it in Node.

export const OLD_SIGNUPS_TITLE = "Sign-ups before 30 Nov 2026.csv";
/** A document holds at most this many bytes (MAX_SAVED_DOC_BYTES in
 *  bash-sandbox.ts: the DO's SQLite allows 2 MB per value) */
export const OLD_SIGNUPS_DOC_MAX_BYTES = 1_900_000;
/** The columns of the old table, in this order; any other column follows */
const KNOWN_COLUMNS = ["email", "name", "message", "page", "created_at"];
/** How the AI is told where the document came from (readFile) */
const SOURCE = "the website's old sign-up form";

/** The part of the DO's storage used here (also a Node shim in tests). */
export interface Storage {
  sql: { exec(query: string, ...bindings: any[]): Iterable<any> & { toArray(): any[] } };
  transactionSync<T>(fn: () => T): T;
}

/** One CSV field (RFC 4180): quoted when it holds a comma, quote or line
 *  break, quotes doubled. Text a spreadsheet would run as a formula
 *  (= + - @, tab, carriage return at the start) gets a leading ' first. */
export function csvField(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (values: unknown[]) => values.map(csvField).join(",") + "\r\n";

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** A UTF-8 byte order mark first, so Excel reads accents and other
 *  non-ASCII characters right */
export const CSV_BOM = "﻿";

/** The CSV of these rows (BOM and header first), split into documents of
 *  at most maxBytes each, every part with the BOM and the header. */
export function signupCsvParts(columns: string[], rows: Record<string, unknown>[], maxBytes = OLD_SIGNUPS_DOC_MAX_BYTES): string[] {
  const header = CSV_BOM + csvRow(columns);
  const parts: string[] = [];
  let cur = header;
  let curBytes = utf8Bytes(header);
  for (const r of rows) {
    const line = csvRow(columns.map((c) => r[c]));
    const n = utf8Bytes(line);
    if (curBytes + n > maxBytes && cur !== header) {
      parts.push(cur);
      cur = header;
      curBytes = utf8Bytes(header);
    }
    // (A row is at most about 1.3 KB: the form cut name and message)
    cur += line;
    curBytes += n;
  }
  parts.push(cur);
  return parts;
}

/** The document titles for n parts. */
export function partTitles(n: number): string[] {
  if (n <= 1) return [OLD_SIGNUPS_TITLE];
  const base = OLD_SIGNUPS_TITLE.replace(/\.csv$/, "");
  return Array.from({ length: n }, (_, i) => `${base} (part ${i + 1} of ${n}).csv`);
}

export interface ExportResult {
  /** nothing: neither table is there; dry: what a real run would do;
   *  exported: rows written and tables dropped; dropped: no rows, tables
   *  dropped; refused: rows, but no place to write them safely (reason),
   *  so nothing changed */
  outcome: "nothing" | "dry" | "exported" | "dropped" | "refused";
  reason?: string;
  /** The old tables found */
  tables: string[];
  /** Sign-ups in `lead` */
  rows: number;
  /** The documents written (in a dry run: that would be written) */
  documents: string[];
}

/**
 * Export and drop, once (see above). Synchronous, in one transaction. A dry
 * run (the default) only counts.
 */
export function exportOldSignups(storage: Storage, opts: { confirm?: boolean; maxBytes?: number; now?: string } = {}): ExportResult {
  const sql = storage.sql;
  return storage.transactionSync((): ExportResult => {
    const have = new Set(
      sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('lead', 'signup_ip', 'document', 'document_source')")
        .toArray()
        .map((r: any) => String(r.name))
    );
    const tables = ["lead", "signup_ip"].filter((t) => have.has(t));
    if (!tables.length) return { outcome: "nothing", tables, rows: 0, documents: [] };
    const rows = have.has("lead") ? Number((sql.exec("SELECT COUNT(*) AS n FROM lead").toArray()[0] as any)?.n || 0) : 0;
    let parts: string[] = [];
    if (rows > 0) {
      const all = sql.exec("PRAGMA table_info(lead)").toArray().map((c: any) => String(c.name)).filter((c: string) => c !== "id");
      const columns = [...KNOWN_COLUMNS.filter((c) => all.includes(c)), ...all.filter((c: string) => !KNOWN_COLUMNS.includes(c))];
      const order = all.includes("created_at") ? "created_at DESC, rowid DESC" : "rowid DESC";
      const list = sql.exec(`SELECT ${columns.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ")} FROM lead ORDER BY ${order}`).toArray() as Record<string, unknown>[];
      parts = signupCsvParts(columns, list, opts.maxBytes);
    }
    const documents = parts.length ? partTitles(parts.length) : [];
    if (opts.confirm !== true) return { outcome: "dry", tables, rows, documents };
    if (parts.length) {
      // The document and its untrusted mark need their tables (the DO's
      // route creates document_source first, see company-do.ts): without
      // them, stop here, before anything is dropped
      const missing = ["document", "document_source"].filter((t) => !have.has(t));
      if (missing.length) return { outcome: "refused", reason: `no ${missing.join(" or ")} table`, tables, rows, documents: [] };
      const now = opts.now || new Date().toISOString();
      parts.forEach((content, i) => {
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, documents[i], content, now);
        sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", id, SOURCE, now);
      });
    }
    for (const t of tables) sql.exec(`DROP TABLE ${t}`);
    return { outcome: parts.length ? "exported" : "dropped", tables, rows, documents };
  });
}

/** The admin batch's request body: a dry run unless it is a JSON object
 *  with confirm "export" and no dry field (and no ?dry in the URL). */
export function parseExportRequest(text: string, url: URL): { dry: boolean; limit: number; after: string } {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {}
  const isObject = !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
  const b = (isObject ? parsed : {}) as { limit?: unknown; after?: unknown; confirm?: unknown; dry?: unknown };
  return {
    dry: !isObject || url.searchParams.has("dry") || "dry" in b || b.confirm !== "export",
    limit: Math.max(1, Math.min(50, Math.floor(Number(b.limit) || 20))),
    after: typeof b.after === "string" ? b.after : ""
  };
}
