-- How the session behind each action in the company's activity signed in
-- (src/platform/audit.ts SignIn): "auto-connect", "sign-in", "API token",
-- "website" and so on. Worked out by our server from the connection or the
-- route, never from a name a client gives itself (via holds that name).
-- NULL: a row from before this column, shown as unknown.
ALTER TABLE company_audit ADD COLUMN signed_in TEXT;
