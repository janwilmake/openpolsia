-- /dashboard's visitors and sign-ups per company (overview-numbers.ts),
-- without waking each company's DO on a page load: the company DO copies
-- its analytics' daily totals here (company-do.ts syncTraffic, at most every
-- few minutes after counting; the first time since the DO started: every
-- day since the start of last month). Production apps only, humans only:
-- visitors is the sum over its apps of each app's unique visitors that
-- UTC day (an_day.visitors), signups the form submissions (an_day.forms)
-- and sign-ups posted by script (analytics.ts trafficDays).
-- Aggregates only, nothing about a visitor. Additive only.
CREATE TABLE IF NOT EXISTS company_traffic_day (
  company_id TEXT NOT NULL,
  day TEXT NOT NULL,                 -- YYYY-MM-DD (UTC)
  visitors INTEGER NOT NULL DEFAULT 0,
  signups INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, day)
);
