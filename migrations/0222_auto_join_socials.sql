-- Who joined a company by auto-connect saw no page that says it can use their
-- own social accounts (src/capabilities/social/join-share.ts). Set at that
-- join, to its time: their accounts stay out of the company until they say
-- yes on its page (then NULL again). NULL: joined by an invite, whose page
-- says it. Goes with the row when they leave.
ALTER TABLE company_member ADD COLUMN socials_wait_at TEXT;
-- Those who joined that way already: from now on, until their yes.
UPDATE company_member SET socials_wait_at = created_at
 WHERE EXISTS (SELECT 1 FROM claude_org_person p WHERE p.company_id = company_member.company_id AND p.user_id = company_member.user_id AND p.joined = 1);
