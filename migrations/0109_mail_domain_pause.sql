-- Email on own domains paused (mail-domain.ts mailDomainGate): the owner
-- lost the gate (no running Company plan, no saved card with auto-recharge
-- or a monthly top-up). While paused the AI sends from the brand's address;
-- mail to the domain still arrives. Back once the owner passes again;
-- removed by the daily sweep GATE_GRACE_DAYS (14) after paused_at.
-- user_id: the owner when it was paused (another owner since, a handover:
-- the row goes and the clock starts again for the new owner). warned_at:
-- the founder's email went out (tried again every 15 minutes until then).
-- Additive only: until it is applied nothing is paused, and the daily sweep
-- fails (removes nothing) instead of removing at once.
CREATE TABLE IF NOT EXISTS mail_domain_pause (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  paused_at TEXT NOT NULL,
  warned_at TEXT
);
