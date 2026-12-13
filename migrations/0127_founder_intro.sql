-- Who the founder is, in a few lines they gave for it and approved
-- (src/platform/founder-intro.ts): for ideas that fit them. One row per
-- account, also while there is no text: when we asked, and that they don't
-- want one. Only theirs: no company has it, and it goes with the account.
-- Additive only.
CREATE TABLE IF NOT EXISTS founder_intro (
  user_id TEXT PRIMARY KEY,
  intro TEXT,                         -- at most 600 characters, NULL: none
  links TEXT NOT NULL DEFAULT '[]',   -- JSON list, at most 5 https addresses
  updated_at TEXT,
  skipped_at TEXT,                    -- they don't want one, or deleted it: never asked again
  asked_at TEXT,                      -- the last time their AI got the question
  asks INTEGER NOT NULL DEFAULT 0,    -- at most 2, a week apart
  looked_at TEXT                      -- the last search for their public page (founder-lookup.ts), at most once in 30 days; what it found is not kept
);
