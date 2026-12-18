-- Sign-up codes the networks email are no longer read or kept (the social
-- link, src/capabilities/social/social-link.ts; made in 0149): the table goes,
-- with any code still in it (kept 30 minutes at most). The emails themselves
-- are in the company's inbox as before.
-- The worker before this one only touches the table where a failure is caught.
DROP TABLE IF EXISTS social_link_code;
