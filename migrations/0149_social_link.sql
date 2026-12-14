-- The social link (src/capabilities/social/social-link.ts): one page per
-- founder where someone who sets up their social accounts (a freelancer, a
-- colleague) connects them for one or many of the founder's businesses,
-- with no account here. Additive only: two new tables and one new column.

-- One link. id: SHA-256 of the token in its URL (the token itself is never
-- stored). user_id and grant_id: the founder and the connection that made
-- it (it works only while that connection is live and the founder still
-- an owner or admin of each business). companies and networks: JSON arrays
-- of company ids and network ids (the grid's rows and columns). log: JSON
-- array of what was connected through it ({c, n, w, at}), for the founder's
-- emails. done_at: the "everything is connected" email went; digest_at: the
-- last daily digest.
CREATE TABLE IF NOT EXISTS social_link (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  companies TEXT NOT NULL,
  networks TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  done_at INTEGER,
  digest_at INTEGER,
  log TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS social_link_user ON social_link (user_id, expires_at);

-- A one-time connect link made from the social link's page (bound to the
-- contributor's browser by its hash, like an invite's)
ALTER TABLE social_connect_link ADD COLUMN social_link_id TEXT;

-- Sign-up codes from the social networks (Instagram, Meta, TikTok, X,
-- LinkedIn, Pinterest, Google, Bluesky) that reached a business's sign-up
-- address while a social link for it is open (signup-codes.ts): only the
-- subject and the code, sealed (secrets.ts), shown on that one link's page
-- (link_id) for 30 minutes and then deleted. The email itself stays in the
-- company's inbox as always.
CREATE TABLE IF NOT EXISTS social_link_code (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  sealed TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS social_link_code_company ON social_link_code (company_id, at);
CREATE INDEX IF NOT EXISTS social_link_code_link ON social_link_code (link_id, at);
