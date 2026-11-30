-- Active and inactive companies of subscribers (see src/plan.ts). A
-- subscriber's plan covers subscribed_company_count companies: those have
-- active = 1, the others 0 (website and apps stay online, the AI doesn't
-- work on them, the chat is off). For users without a subscription the flag
-- is ignored (NULL until they subscribe).
ALTER TABLE "company" ADD COLUMN active INTEGER;
-- When the company last became active (a smaller plan pauses the most
-- recently activated companies first)
ALTER TABLE "company" ADD COLUMN activated_at TEXT;
-- The last time the founder swapped which company is active (at most once a
-- day; a smaller plan that pauses a company counts as that day's swap)
ALTER TABLE "user_billing" ADD COLUMN last_company_switch_at TEXT;
-- The company the founder added a plan slot for: the next free slot goes to
-- it (set before the Stripe update, read and cleared when slots are filled)
ALTER TABLE "user_billing" ADD COLUMN preferred_activate_id TEXT;

-- Backfill for subscribers: the oldest subscribed_company_count companies
-- are active (the rule that applied until now), the newer ones inactive
UPDATE "company" SET active = CASE
  WHEN (
    SELECT COUNT(*) FROM "company" AS older
    WHERE older.user_id = "company".user_id
      AND (older.created_at < "company".created_at OR (older.created_at = "company".created_at AND older.id < "company".id))
  ) < (
    SELECT COALESCE(b.subscribed_company_count, 0) FROM user_billing AS b WHERE b.user_id = "company".user_id
  ) THEN 1 ELSE 0 END
WHERE user_id IN (SELECT user_id FROM user_billing WHERE subscription_status = 'active');

UPDATE "company" SET activated_at = created_at WHERE active = 1;
