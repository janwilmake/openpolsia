-- How many people answered each day's email (src/capabilities/email/
-- mail-record.ts). Apply this before deploying the code that uses it.
-- NULL: the days from before replies were counted (unknown, not 0). The kind
-- can now also be first_contact: sendMail to someone who made contact elsewhere.
ALTER TABLE mail_record_day ADD COLUMN replied INTEGER;
