// One order for every chat row (chat_message): the next created_at, after
// every row stored so far and never before now, so ORDER BY created_at is
// the order things happened in, whoever wrote them (see chat-log.ts). Its
// own module, without imports, so small modules (secrets.ts) can use it.

/** The next created_at for a chat row. */
export function chatAt(sql: { exec(query: string, ...args: any[]): any }): string {
  const r = [...sql.exec("SELECT MAX(created_at) AS at FROM chat_message")][0] as any;
  const last = r?.at ? Date.parse(String(r.at)) : NaN;
  return new Date(Math.max(Date.now(), Number.isNaN(last) ? 0 : last + 1)).toISOString();
}
