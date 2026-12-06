-- Mastodon for first-party social posting (src/capabilities/social/
-- social-mastodon.ts). LinkedIn company pages need no table of their own:
-- their accounts are social_account rows (network 'linkedin_page'), and a
-- sign-in that administers several Pages waits in social_page_choice.
--
-- social_mastodon_app: Mastodon has no central developer app, so we
-- register one on each server (POST /api/v1/apps) the first time a founder
-- connects an account there, and keep it for every company after. Rows are
-- never overwritten: a new registration (two at once, or one after the
-- server forgot ours: invalid_at) is a row of its own, so every account's
-- token stays revocable with the app it was given to. The client secret is
-- sealed (secrets.ts seal), never shown or logged. redirect_uris: the JSON
-- list registered with the server (both brands' /connect/mastodon/callback).
CREATE TABLE IF NOT EXISTS social_mastodon_app (
  instance TEXT NOT NULL,
  client_id TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- ms: the server refused this client (invalid_client); new sign-ins register another
  invalid_at INTEGER,
  PRIMARY KEY (instance, client_id)
);

-- A Mastodon sign-in's server (its host name) and the app it started with:
-- the callback exchanges the code there, with that app. NULL for every
-- other network.
ALTER TABLE social_oauth_state ADD COLUMN instance TEXT;
ALTER TABLE social_oauth_state ADD COLUMN client_id TEXT;

-- A Mastodon account's app on its server (the one its token was given to:
-- revoking needs it). NULL for every other network.
ALTER TABLE social_account ADD COLUMN client_id TEXT;
