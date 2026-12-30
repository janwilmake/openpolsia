-- Who joined through Claude before migration 0223 gets the email that says so
-- (src/mcp/auto-connect-mail.ts) at the next 15-minute cron. SENDS MAIL: only
-- after the release and on Jan's yes. First count them (told_before in
-- scripts/owner-yes-check.sql). At the latest a month after the first of them
-- joined (GDPR art. 14(3)). last_at: the cron takes who came in within 30 days.
UPDATE claude_org_person SET told_at = NULL WHERE joined = 1 AND told_at = 'before';
