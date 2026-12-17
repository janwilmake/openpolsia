-- What we found out about each person who signs up (src/platform/pages/admin-onboarding.ts):
-- the founder research (one researcher per sign-up) pushes it here through
-- POST /admin/api/onboarding/<user id>, and /admin/onboarding shows it next to
-- where they stand, so the owner sees what kind of customers come in.
-- Admin only; deleted with the account (account.ts). Additive only.
CREATE TABLE IF NOT EXISTS founder_profile (
  user_id TEXT PRIMARY KEY,
  headline TEXT,    -- who they are, one line
  business TEXT,    -- what they run or want to start
  niche TEXT,       -- one short label to group by, e.g. "coaching", "local services"
  fit TEXT,         -- fit | maybe | low | competitor | risk
  finding TEXT,     -- the one concrete thing found
  next TEXT,        -- the next step with them
  links TEXT NOT NULL DEFAULT '[]', -- JSON list of https addresses (public sources)
  photo TEXT,       -- a small picture as a data: URL (jpeg, png or webp, at most 48 KB)
  photo_source TEXT, -- where the picture is from (https address)
  updated_at TEXT NOT NULL,
  updated_by TEXT   -- the admin actor's label
);
