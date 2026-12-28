-- AI on the phone, turned on by the company's owner on /phone/ai
-- (src/capabilities/phone/phone-ai-optin.ts): one row per yes, kept as proof
-- of it. Running while off_at is NULL and on_by is still the company's owner;
-- a handover ends it for good (off_by 'handover'), a move of the phone to
-- another company of the same owner takes it along (off_by 'moved', and a
-- running row there).
-- Kept 7 years after the company is deleted, like the DPA's acceptance
-- (company_dpa); on_by and off_by are cleared when their account is deleted.
-- Additive only. Before it is applied only the companies PHONE_AI_COMPANIES
-- names have an AI, and the page says "not available yet".
CREATE TABLE IF NOT EXISTS phone_ai_optin (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  on_at TEXT NOT NULL,         -- ISO time
  on_by TEXT NOT NULL,         -- the user who did (the owner then)
  terms_version TEXT NOT NULL, -- the terms the text goes with (phone-ai-terms.ts)
  dpa_version TEXT NOT NULL,   -- /dpa's "Last updated" then
  agreed TEXT NOT NULL,        -- the text on the page, word for word
  off_at TEXT,
  off_by TEXT,                 -- the user, 'handover', 'moved' or 'deleted'
  deleted_at TEXT              -- the company was deleted (ISO); gone 7 years later
);
CREATE UNIQUE INDEX IF NOT EXISTS phone_ai_optin_running ON phone_ai_optin (company_id) WHERE off_at IS NULL;
CREATE INDEX IF NOT EXISTS phone_ai_optin_company ON phone_ai_optin (company_id, id);
CREATE INDEX IF NOT EXISTS phone_ai_optin_deleted ON phone_ai_optin (deleted_at);
-- What all AI calls together cost this month (phone-ai.ts tellUs), every 15 minutes
CREATE INDEX IF NOT EXISTS phone_ai_session_created ON phone_ai_session (created_at);
