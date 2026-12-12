-- Why someone is invited to a company, in the inviter's own words, and the
-- first message for their own AI (src/platform/invite-why.ts). NULL: not
-- said. Additive only.
ALTER TABLE company_invite ADD COLUMN why TEXT;
ALTER TABLE company_invite ADD COLUMN task TEXT;
