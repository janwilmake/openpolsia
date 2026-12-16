-- "You got your first sign-up", then at most one summary a day, to a
-- company's owner (src/platform/signup-mail.ts). Additive only. Until it is
-- applied nothing is sent. 0166 is old_forms (#676), 0167 mail_steps (#679).
CREATE TABLE IF NOT EXISTS signup_mail (
  company_id TEXT PRIMARY KEY,
  first_at TEXT,                      -- the first email ("You got your first sign-up"); NULL: the company had sign-ups before these emails began
  sent_at TEXT NOT NULL,              -- the last email, first or summary ('' : none yet)
  pending INTEGER NOT NULL DEFAULT 0, -- live sign-ups since then: the next summary
  off_by TEXT,                        -- the owner who stopped these (a next owner starts with them on); NULL: on
  recount INTEGER NOT NULL DEFAULT 0  -- 1: the count failed or the first email didn't go: the hourly cron asks the company again
);
CREATE INDEX IF NOT EXISTS signup_mail_recount ON signup_mail (company_id) WHERE recount = 1;
CREATE INDEX IF NOT EXISTS signup_mail_due ON signup_mail (sent_at) WHERE pending > 0;
