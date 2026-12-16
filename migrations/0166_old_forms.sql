-- Old sign-up forms that save (src/capabilities/hosting/old-forms.ts): only
-- for a company with a row here that says its owner was told, by an email of
-- ours, and that nobody said no (src/platform/old-forms-gate.ts). Nothing
-- writes told_at yet: the email goes out after Jan approves its text.
-- Additive only: until it is applied no old form saves.
CREATE TABLE IF NOT EXISTS old_form_company (
  company_id TEXT PRIMARY KEY,
  told_user TEXT,                    -- the owner we told (user id): another owner since then must be told again
  told_at TEXT,                      -- when that email was sent (ISO)
  told_mail TEXT,                    -- the provider's id of that email: the proof
  no_at TEXT,                        -- they said no (ISO): off for good, also for a later owner
  no_by TEXT,                        -- who: a user id ('' after their account was deleted)
  no_via TEXT                        -- link (in the email) | mcp (their AI)
);
