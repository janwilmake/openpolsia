// The company's internal log (chat_message in the company DO): what an
// outside agent did over MCP (mcp-tools.ts) and other notes, for
// OpenPolsia support (admins read it in /admin/api/company/:id). Once the
// company AI's chat; the founder doesn't see it.

type Sql = { exec(query: string, ...args: any[]): any };

/** The next created_at for a row: after every row stored so far and never
 *  before now, so ORDER BY created_at is the order things happened in. */
export function chatAt(sql: Sql): string {
  const r = [...sql.exec("SELECT MAX(created_at) AS at FROM chat_message")][0] as any;
  const last = r?.at ? Date.parse(String(r.at)) : NaN;
  return new Date(Math.max(Date.now(), Number.isNaN(last) ? 0 : last + 1)).toISOString();
}

/** A note line: an assistant message "(Note: ...)". source "mcp": what an
 *  outside agent did. False when it couldn't be stored (logged; the action
 *  itself stands). */
export function chatNote(sql: Sql, text: string, source: string | null = null): boolean {
  try {
    sql.exec(
      "INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'assistant', ?, ?, ?)",
      crypto.randomUUID(),
      `(Note: ${text})`,
      source,
      chatAt(sql)
    );
    return true;
  } catch (e) {
    console.error("chat note not stored", String((e as any)?.message ?? e).slice(0, 200));
    return false;
  }
}
