// A passkey check for the tests whose subject is something else (stepup.ts;
// its own tests, with a software authenticator: members-test.ts): a ready
// passkey of this user in the database, and the cookie a check with it sets.
import type { DatabaseSync } from "node:sqlite";
import { STEPUP_COOKIE, STEPUP_MS, stepupValue } from "../src/platform/stepup";

export async function stepupFor(db: DatabaseSync, secret: string, userId: string, o: { now?: number; purpose?: string } = {}): Promise<string> {
  const id = `testkey_${userId}`;
  db.prepare(`INSERT OR IGNORE INTO account_passkey (id, user_id, rp_id, public_key, created_at, ready_at) VALUES (?, ?, 'openpolsia.com', 'x', '2026-01-01T00:00:00.000Z', 0)`).run(id, userId);
  // A check for one thing only has a row, gone once it is used
  const only = o.purpose ? { purpose: o.purpose, id: crypto.randomUUID().replace(/-/g, "") } : null;
  if (only) db.prepare(`INSERT INTO account_passkey_challenge (id, user_id, challenge, kind, purpose, expires_at) VALUES (?, ?, '', 'check', ?, ?)`).run(only.id, userId, only.purpose, Date.now() + STEPUP_MS);
  return `${STEPUP_COOKIE}=${await stepupValue(secret, userId, id, o.now, only)}`;
}
