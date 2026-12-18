// For tests: a founder who passes the gate (src/platform/pricing.ts
// AUTO_CHARGE_READY_SQL), or no longer. A saved card and a monthly top-up
// that runs, without a Stripe subscription and with auto-recharge off, so
// nothing in a test is charged by it. The gate's tables are made when the
// test's database lacks them (later migrations still run: they use
// IF NOT EXISTS).
import type { DatabaseSync } from "node:sqlite";

export const GATE_TABLES = `
  CREATE TABLE IF NOT EXISTS wallet (
    user_id TEXT PRIMARY KEY, auto_on INTEGER NOT NULL DEFAULT 0, auto_below_cents INTEGER NOT NULL DEFAULT 500, auto_amount_cents INTEGER NOT NULL DEFAULT 2000,
    auto_month_max_cents INTEGER NOT NULL DEFAULT 10000, payment_method_id TEXT, card_label TEXT, recharge_inflight TEXT, recharge_inflight_at TEXT,
    low_alert_month TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS monthly_topup (
    user_id TEXT PRIMARY KEY, subscription_id TEXT UNIQUE, amount_cents INTEGER NOT NULL, status TEXT NOT NULL, next_charge_at TEXT, trial_ended_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS v3_grandfather (company_id TEXT PRIMARY KEY, at TEXT NOT NULL);
`;

/** The founder passes the gate (on), or lost it: the top-up cancelled,
 *  auto-recharge off, the card still saved. */
export function setPaid(db: DatabaseSync, userId: string, on = true) {
  db.exec(GATE_TABLES);
  const at = "2026-12-01T00:00:00.000Z";
  db.prepare(
    `INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES (?1, 0, 'pm_test', 'visa 4242', ?2, ?2)
     ON CONFLICT(user_id) DO UPDATE SET payment_method_id = COALESCE(payment_method_id, 'pm_test')${on ? "" : ", auto_on = 0"}`
  ).run(userId, at);
  db.prepare(
    `INSERT INTO monthly_topup (user_id, amount_cents, status, created_at, updated_at) VALUES (?1, 2000, ?2, ?3, ?3)
     ON CONFLICT(user_id) DO UPDATE SET status = excluded.status`
  ).run(userId, on ? "active" : "canceled", at);
}
