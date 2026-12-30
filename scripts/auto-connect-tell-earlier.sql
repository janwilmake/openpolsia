-- Who joined through Claude before migration 0223 gets the email that says so
-- (src/mcp/auto-connect-mail.ts) at the next 15-minute cron, however long ago
-- they last came in, and also when they have left the company since. SENDS
-- MAIL: only after the release and on Jan's yes. At the latest a month after
-- the first of them joined (GDPR art. 14(3)). Before it and half an hour after
-- it: scripts/owner-yes-check.sql. told_before goes to told_due and then to
-- told; told_due still above 0: not sent, look at the log.
UPDATE claude_org_person SET told_at = 'due' WHERE joined = 1 AND told_at = 'before';
