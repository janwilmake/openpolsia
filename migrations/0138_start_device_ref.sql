-- Where people stop in "Get started", by the kind of browser (start-flow.ts
-- countStart): a phone, a computer, or the browser inside an app (X,
-- Instagram, Facebook, LinkedIn, TikTok, Threads, Snapchat, another app).
-- Counts per day only, like start_count: no address, no user agent.
-- step: seen, start, choice, in (the first page of the flow signed in), ai.
CREATE TABLE IF NOT EXISTS start_device (
  day TEXT NOT NULL,
  step TEXT NOT NULL,
  device TEXT NOT NULL,
  brand TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, step, device, brand)
);

-- The landing address's ?ref= (signup-source.ts), next to utm_campaign.
-- Additive: before it is applied, sign-ups are stored without it.
ALTER TABLE signup_source ADD COLUMN ref TEXT;
