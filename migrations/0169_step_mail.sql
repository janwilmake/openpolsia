-- The emails with the next step themselves (src/platform/step-mail.ts),
-- kept with the yes they rest on (mail_steps, 0167): which went, when, the
-- step the founder was on then, and why they ended. Goes with the account;
-- in its export. Additive only.
ALTER TABLE mail_steps ADD COLUMN emails TEXT NOT NULL DEFAULT '';   -- the numbers sent, "2,3" (step-mail.ts SUBJECTS); each once
ALTER TABLE mail_steps ADD COLUMN emailed_at TEXT;                   -- the last one, ISO; at most one a week
ALTER TABLE mail_steps ADD COLUMN emailed_step TEXT;                 -- founder-step.ts's step then
ALTER TABLE mail_steps ADD COLUMN idle INTEGER NOT NULL DEFAULT 0;   -- emails in a row without an answer, since the last yes
ALTER TABLE mail_steps ADD COLUMN ended TEXT;                        -- NULL: going on; 'replied', 'unanswered twice'
