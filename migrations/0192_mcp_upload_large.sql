-- Large uploads (src/mcp/mcp-upload-large.ts): POST <uploadLink's link>/sign
-- turns the link into a session (session_until, ms; expires_at moves to it,
-- so the link's one normal upload, the small files, works as long); each
-- file signed gets a row in mcp_upload_part, with the size it declared, its
-- R2 key and the staging key its signed link writes (mcp-large/<company>/
-- ...). /done (and the cron, once the session is over) adopts what landed
-- in staging: a copy of the path's file to the trash, R2 copies staging
-- over the key, indexed and billed; or refused, or missing; then
-- closed_at. Nothing
-- at the key itself is ever written by a link. swept_at: the cron's last
-- pass (a big session doesn't hold up the others). Rows go with their link
-- (pruneMcpUploads), with what their links wrote. Additive only.
ALTER TABLE mcp_upload ADD COLUMN session_until INTEGER;
ALTER TABLE mcp_upload ADD COLUMN closed_at INTEGER;
ALTER TABLE mcp_upload ADD COLUMN swept_at INTEGER;
CREATE INDEX IF NOT EXISTS mcp_upload_open_session ON mcp_upload (session_until) WHERE session_until IS NOT NULL AND closed_at IS NULL;
CREATE TABLE IF NOT EXISTS mcp_upload_part (
  token_hash TEXT NOT NULL,
  title TEXT NOT NULL,       -- its path in company files (folder/path)
  rel TEXT NOT NULL,         -- its path in the folder, as sent
  r2_key TEXT NOT NULL,      -- <companyId>/files/<title>
  staging_key TEXT NOT NULL, -- what its link writes: mcp-large/<companyId>/...
  declared INTEGER NOT NULL, -- bytes, as /sign was told (and signed: R2 keeps it exact)
  signed_at INTEGER NOT NULL,
  cap_day TEXT,              -- the day (UTC) its daily limits were taken
  valid_until INTEGER NOT NULL, -- its link's end
  trash_id TEXT,             -- what the path held, in the trash ('' none; '~<id>' being copied; '!<id>'/'!' copied over)
  copy_etag TEXT,            -- the path's ETag right after the copy over it (still ours?)
  state TEXT NOT NULL DEFAULT 'signed', -- signed, adopting, saved, refused, missing
  claimed_at INTEGER,        -- adopting since (a pass that died: taken again later)
  size INTEGER,              -- saved: its bytes
  reason TEXT,               -- refused or missing: why
  PRIMARY KEY (token_hash, title)
) WITHOUT ROWID;
