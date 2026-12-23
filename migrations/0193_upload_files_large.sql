-- The drop zone's large files (mcp-upload-files.ts): its first POST /sign
-- makes a link of uploadLink's kind for the same grant, company and folder
-- (mcp_upload, never handed out), whose session /sign and /done use
-- (mcp-upload-large.ts) and the cron closes. Its token_hash here.
ALTER TABLE mcp_upload_files ADD COLUMN large_hash TEXT;
