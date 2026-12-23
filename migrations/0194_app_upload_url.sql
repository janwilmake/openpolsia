-- Apps' signed upload links (env.FILES.uploadUrl, mcp-upload-large.ts):
-- each app environment's links of an hour are the parts of one session in
-- mcp_upload with scope 'app:<app>:<env>' (NULL: an uploadLink's or a drop
-- zone's), so env.FILES.confirm and the cron's pass index and bill them as
-- /done does.
ALTER TABLE mcp_upload ADD COLUMN scope TEXT;
CREATE INDEX IF NOT EXISTS mcp_upload_scope ON mcp_upload (company_id, scope) WHERE scope IS NOT NULL;
-- A path's links across sessions (an app's next hour signs it again: the
-- older link's object is never saved over the newer one's)
CREATE INDEX IF NOT EXISTS mcp_upload_part_key ON mcp_upload_part (r2_key, signed_at);
