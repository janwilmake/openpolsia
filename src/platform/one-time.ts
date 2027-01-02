// One-time tokens (one_time, migration 0201): one table and one take for the
// links and sign-in states that work once, for a while, for one person.
// - issueToken: a new token of a kind. Only sha256(kind + ":" + token) is
//   stored, so a token of one kind never opens another, and a stolen table
//   opens nothing.
// - takeToken: the one use. UPDATE ... SET used_at WHERE used_at IS NULL AND
//   expires_at > now, bound to the person (and, if given, the connection) it
//   was made for: of two clicks at once, one wins. releaseToken gives it back
//   when what it started changed nothing.
// - peekToken: the open row (not used, not expired, theirs), for a page
//   before the click. findToken: the row in any state, for the page that
//   says why a link doesn't work.
// Rows go a day past their end (retention-list.ts), and with the account
// (account.ts: one line in the delete, one in the export).
// Not here: Better Auth's verification (the library owns it), mcp_token and
// mcp_grant (OAuth, long-lived), the Stripe setup and shared links (state,
// not tokens).
import { b64url, sha256Hex } from "./encode";

/** Each kind is also its hash's prefix (the same hash the old tables kept). */
export type OneTimeKind = "wallet-link" | "account-delete" | "mcp-token" | "ads-oauth" | "text-us";

export interface OneTime<P = Record<string, unknown>> {
  hash: string;
  kind: OneTimeKind;
  user_id: string;
  grant_id: string | null;
  company_id: string | null;
  payload: P;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

/** Whom a take or peek is for: always the person, and the connection when it must be the one that made it (null or left out: any). */
export interface For {
  user: string;
  grant?: string | null;
}

export const oneTimeHash = (kind: OneTimeKind, token: string): Promise<string> => sha256Hex(kind + ":" + token);

type Raw = Omit<OneTime, "payload"> & { payload: string | null };
const parsed = <P>(r: Raw | null): OneTime<P> | null => (r ? { ...r, payload: (r.payload ? JSON.parse(r.payload) : {}) as P } : null);
const whereFor = (who: For) => ` AND user_id = ?${who.grant != null ? " AND grant_id = ?" : ""}`;
const argsFor = (who: For) => (who.grant != null ? [who.user, who.grant] : [who.user]);

/** A new token (prefix + 43 characters, or the caller's own random one): only its hash is stored. */
export async function issueToken(
  db: D1Database,
  kind: OneTimeKind,
  o: { user: string; grant?: string | null; company?: string | null; payload?: Record<string, unknown> },
  ttlMs: number,
  prefix = "",
  now = Date.now(),
  token = prefix + b64url(crypto.getRandomValues(new Uint8Array(32)))
): Promise<string> {
  await db
    .prepare(`INSERT INTO one_time (hash, kind, user_id, grant_id, company_id, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(await oneTimeHash(kind, token), kind, o.user, o.grant ?? null, o.company ?? null, o.payload ? JSON.stringify(o.payload) : null, now, now + ttlMs)
    .run();
  return token;
}

/** The one use: the row when this call took it, else null (used, expired, someone else's, unknown). */
export async function takeToken<P = Record<string, unknown>>(db: D1Database, kind: OneTimeKind, hash: string, who: For, now = Date.now()): Promise<OneTime<P> | null> {
  return parsed<P>(
    await db
      .prepare(`UPDATE one_time SET used_at = ? WHERE hash = ? AND kind = ?${whereFor(who)} AND used_at IS NULL AND expires_at > ? RETURNING *`)
      .bind(now, hash, kind, ...argsFor(who), now)
      .first<Raw>()
  );
}

/** The row if it is still open for them (not used, not expired). Reads only. */
export async function peekToken<P = Record<string, unknown>>(db: D1Database, kind: OneTimeKind, hash: string, who: For, now = Date.now()): Promise<OneTime<P> | null> {
  return parsed<P>(
    await db
      .prepare(`SELECT * FROM one_time WHERE hash = ? AND kind = ?${whereFor(who)} AND used_at IS NULL AND expires_at > ?`)
      .bind(hash, kind, ...argsFor(who), now)
      .first<Raw>()
  );
}

/** The row in any state (for the page that says why it doesn't work). */
export async function findToken<P = Record<string, unknown>>(db: D1Database, kind: OneTimeKind, hash: string): Promise<OneTime<P> | null> {
  return parsed<P>(await db.prepare(`SELECT * FROM one_time WHERE hash = ? AND kind = ?`).bind(hash, kind).first<Raw>());
}

/** A taken token usable again (what it started changed nothing). */
export async function releaseToken(db: D1Database, kind: OneTimeKind, hash: string, user: string): Promise<void> {
  await db.prepare(`UPDATE one_time SET used_at = NULL WHERE hash = ? AND kind = ? AND user_id = ?`).bind(hash, kind, user).run();
}
