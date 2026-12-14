// The company log's table (company-log.ts), apart: the company's object
// makes it on start, without loading the rest of the log's code.
type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };

export const LOG_SQL = `
  CREATE TABLE IF NOT EXISTS company_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    who TEXT NOT NULL,
    mode TEXT NOT NULL,
    intention TEXT NOT NULL,
    did TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT 'pending',
    note TEXT,
    updated_at TEXT NOT NULL,
    done_at TEXT,
    resolved_by TEXT
  );
  CREATE INDEX IF NOT EXISTS company_log_done ON company_log (done_at) WHERE result = 'done';
`;

const ready = new WeakSet<object>();
/** The table, once per database */
export function ensureLog(sql: Sql): void {
  if (ready.has(sql)) return;
  sql.exec(LOG_SQL);
  // A table made before resolved_by was in it gets the column
  try {
    [...sql.exec("SELECT resolved_by FROM company_log LIMIT 1")];
  } catch {
    sql.exec("ALTER TABLE company_log ADD COLUMN resolved_by TEXT");
  }
  ready.add(sql);
}
