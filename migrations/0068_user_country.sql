-- Where founders are (src/platform/founder-country.ts): the two-letter
-- country of the request a founder was first seen on, from Cloudflare
-- (request.cf.country): at sign-up (Google sign-in, auth.ts), at a sign-in,
-- or when they allow an MCP connection (mcp-oauth.ts consent). Only the
-- country: no IP address, no city. Written once (first seen), never changed.
-- NULL for users from before this and when Cloudflare doesn't know it; no
-- backfill (no table holds a founder's country; analytics' countries are
-- site visitors'). /admin/metrics "Founders by country". 0065 and 0066 are
-- taken by open PRs, 0067 by founder_activity_day.
ALTER TABLE "user" ADD COLUMN country TEXT;
