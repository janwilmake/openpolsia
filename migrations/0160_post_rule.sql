-- The posting rule (src/capabilities/social/post-rule.ts, decision of 15
-- December 2026): the owner lets their AI approve its own post cards on
-- these networks (JSON list; [] is every network but TikTok), at most
-- max_per_day a day (NULL: no limit of its own). Set only by the owner's
-- click on a confirm link; user_id is that owner, and the rule counts only
-- while they still own the company. Before this is applied there is no
-- rule: every post waits for the founder.
CREATE TABLE IF NOT EXISTS post_rule (
  company_id TEXT PRIMARY KEY,
  networks TEXT NOT NULL DEFAULT '[]',
  max_per_day INTEGER,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Who signed in at the network themselves when the account was connected
-- (social.ts saveAccount), for the rule: it covers only accounts its owner
-- connected. NULL: someone else did (a colleague's invite, a social link's
-- contributor), or it was connected before this; the owner connects it once
-- more to bring it under a rule.
ALTER TABLE social_account ADD COLUMN connected_by TEXT;
