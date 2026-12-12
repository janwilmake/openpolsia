-- The start flow on the platform's own site: landing page, /start, sign-in,
-- the visitor's AI, connected (src/platform/start-flow.ts).

-- One row per person who came through /start without a company: where they
-- are, so /start goes on from there on any device. Their own line (the idea)
-- is not here: that is user.onboarding (migration 0051).
--   method   idea, existing or surprise (onboarding.ts)
--   lang     the language they read it in
--   brand    the site they were on (brand.ts)
--   ai       the AI they chose: a client's ref (pages/clients.ts), and when
CREATE TABLE IF NOT EXISTS start_flow (
  user_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  method TEXT,
  lang TEXT NOT NULL DEFAULT 'en',
  brand TEXT,
  ai TEXT,
  ai_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS start_flow_started ON start_flow (started_at);

-- The steps before sign-in, counted per day: no visitor, no id, no address.
--   step    seen (the landing page), start (Get started), choice, signin
--   detail  choice: the method; signin: google, microsoft or email
CREATE TABLE IF NOT EXISTS start_count (
  day TEXT NOT NULL,
  step TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'en',
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, step, detail, brand, lang)
);
