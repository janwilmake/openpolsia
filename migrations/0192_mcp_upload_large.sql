-- Large uploads (src/mcp/mcp-upload-large.ts): POST <uploadLink's link>/sign
-- turns the link into a session (session_until, ms; expires_at moves to it,
-- so the link's one normal upload, the small files, works as long); each
-- file signed gets a row in mcp_upload_part, with the size it declared and
-- its R2 key. /done (and the cron, once the session is over) looks at what
-- landed: indexed and billed, or deleted, or missing; then closed_at.
-- Rows go with their link (pruneMcpUploads). Additive only.
ALTER TABLE mcp_upload ADD COLUMN session_until INTEGER;
ALTER TABLE mcp_upload ADD COLUMN closed_at INTEGER;
CREATE INDEX IF NOT EXISTS mcp_upload_open_session ON mcp_upload (session_until) WHERE session_until IS NOT NULL AND closed_at IS NULL;
CREATE TABLE IF NOT EXISTS mcp_upload_part (
  token_hash TEXT NOT NULL,
  title TEXT NOT NULL,       -- its path in company files (folder/path)
  rel TEXT NOT NULL,         -- its path in the folder, as sent
  r2_key TEXT NOT NULL,      -- <companyId>/files/<title>
  declared INTEGER NOT NULL, -- bytes, as /sign was told (and signed)
  signed_at INTEGER NOT NULL,
  trash_id TEXT,             -- what was at the path before, in the trash
  state TEXT NOT NULL DEFAULT 'signed', -- signed, saved, refused, missing
  size INTEGER,              -- saved: what R2 holds
  reason TEXT,               -- refused or missing: why
  PRIMARY KEY (token_hash, title)
) WITHOUT ROWID;
