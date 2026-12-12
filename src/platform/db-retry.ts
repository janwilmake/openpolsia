// The central D1 failing for a moment (overloaded, reset, its connection
// lost): what that says nothing about is never decided on it.

/** D1 (or the way to it) failed, not the query: Cloudflare's messages for
 *  an overloaded or reset database, or one that runs a migration file
 *  (`wrangler d1 execute --file`). A constraint, a missing column or a bug
 *  of ours isn't one: it won't pass by itself. */
export function isDbTrouble(e: unknown): boolean {
  const text = String((e as Error)?.message || e);
  return /D1 DB\b|long-running import|Network connection lost|Cannot resolve D1|Internal error (in|while starting up) D1|caused object to be reset|internal error; reference|Failed to parse body as JSON/i.test(text) && !/SQLITE_(ERROR|CONSTRAINT)|no such (table|column)/i.test(text);
}
