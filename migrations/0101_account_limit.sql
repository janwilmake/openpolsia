-- A per-account override of the daily limits a bulk move runs into
-- (src/platform/limit-override.ts), set only by a platform admin
-- (POST /admin/api/limits/<user>, scripts/opadmin.sh limits). factor:
-- the multiplier (> 1), NULL for unlimited. No row: today's limits.
-- Additive only.
CREATE TABLE IF NOT EXISTS account_limit (
  user_id TEXT PRIMARY KEY NOT NULL,
  factor REAL,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL
);
