-- The first company a brand-new founder asks for on the MCP consent page
-- (src/onboarding.ts, pages/mcp-consent.ts): shown only to a user with no
-- company yet, and optional. JSON {"method":"idea"|"existing"|"surprise",
-- "text"?, "link"?, "at"}: the founder's own words, at most 500 characters.
-- whoami and the MCP server instructions tell the agent to make the company
-- from it (createCompany) and put its landing page live at once;
-- createCompany sets it back to NULL. NULL: nothing pending.
ALTER TABLE "user" ADD COLUMN onboarding TEXT;
