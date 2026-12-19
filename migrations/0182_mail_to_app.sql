-- Mail to an app's email handler (src/capabilities/email/mail-routes.ts,
-- app-email.ts): the action "app" of a rule or a catch-all, and which app.
ALTER TABLE mail_route ADD COLUMN app TEXT;
ALTER TABLE mail_domain ADD COLUMN catch_all_app TEXT;

-- An email test's mail to the company (0175, mail-test.ts) that a rule kept
-- from the inbox: where it went ("the app site", "dropped by its rule").
ALTER TABLE mail_test ADD COLUMN in_where TEXT;

-- An email an app is handling now: written before its handler runs, gone
-- once the app took it or the company inbox has it. One left over (a server
-- restarted midway) goes to the inbox within 20 minutes (sweepAppMail),
-- never to the app again.
CREATE TABLE IF NOT EXISTS mail_app_run (
  email_id TEXT NOT NULL,               -- Resend's id of the received email
  company_id TEXT NOT NULL,
  address TEXT NOT NULL,                -- the address it came to
  app TEXT NOT NULL,
  at TEXT NOT NULL,                     -- when it started, or was last looked at
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email_id, company_id)
);
CREATE INDEX IF NOT EXISTS mail_app_run_at ON mail_app_run (at);
