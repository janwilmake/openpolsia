// The formatted version of an email, for our own company's mail app
// (mailbox.ts), beside its text: what came in exactly as it came, what we sent
// as we made it. Someone else's page: the mail app shows it only in a frame
// without scripts, forms or the app's own origin, and loads nothing from
// elsewhere until the owner asks. No AI gets it: the tools read the text, and
// say nothing of what is only in here (it can hide words from a reader).
const HTML_SQL = `CREATE TABLE IF NOT EXISTS email_html (
  id TEXT PRIMARY KEY, -- the email's
  html TEXT NOT NULL,
  cids TEXT NOT NULL DEFAULT '{}' -- JSON: which file (mail-files.ts n) is a picture in it, by its content id
)`;

/** Longer isn't kept: the text is there (a row holds 2 MB, counted in bytes) */
export const HTML_CHARS = 500_000;

/** Keep an email's formatted version. files: the ones it came with, in order. */
export function keepHtml(sql: any, id: string, html: string, files: { cid?: string }[] = []): void {
  if (!html.trim() || html.length > HTML_CHARS) return;
  sql.exec(HTML_SQL);
  const cids = Object.fromEntries(files.flatMap((f, i) => (f.cid ? [[f.cid, i + 1]] : [])));
  sql.exec("INSERT INTO email_html (id, html, cids) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING", id, html, JSON.stringify(cids));
}

export function dropHtml(sql: any, id: string): void {
  sql.exec(HTML_SQL);
  sql.exec("DELETE FROM email_html WHERE id = ?", id);
}

/** Which of these emails have one */
export function withHtml(sql: any, ids: string[]): Set<string> {
  sql.exec(HTML_SQL);
  return new Set([...sql.exec("SELECT id FROM email_html WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids))].map((r: any) => String(r.id)));
}

export function mailHtml(sql: any, id: string): { html: string; cids: Record<string, number> } | null {
  sql.exec(HTML_SQL);
  const r = [...sql.exec("SELECT html, cids FROM email_html WHERE id = ?", id)][0] as { html: string; cids: string } | undefined;
  return r ? { html: String(r.html), cids: JSON.parse(String(r.cids)) } : null;
}
