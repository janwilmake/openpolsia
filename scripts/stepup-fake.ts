// A passkey check for the tests whose subject is something else (stepup.ts;
// its own tests, with a software authenticator: members-test.ts): a ready
// passkey of this user in the database, and the cookie a check with it sets.
import type { DatabaseSync } from "node:sqlite";
import { STEPUP_COOKIE, stepupValue } from "../src/platform/stepup";

export async function stepupFor(db: DatabaseSync, secret: string, userId: string, o: { now?: number; purpose?: string } = {}): Promise<string> {
  const id = `testkey_${userId}`;
  db.prepare(`INSERT OR IGNORE INTO account_passkey (id, user_id, rp_id, public_key, created_at, ready_at) VALUES (?, ?, 'openpolsia.com', 'x', '2026-01-01T00:00:00.000Z', 0)`).run(id, userId);
  return `${STEPUP_COOKIE}=${await stepupValue(secret, userId, id, o.now, o.purpose)}`;
}
