-- Columns and a table from the first billing design (0002, 0005) that
-- nothing reads or writes: billing lives in user_billing (0006) and
-- payments in revenue_event (0008). Better Auth doesn't declare these user
-- columns (src/auth.ts has no additionalFields).
ALTER TABLE "user" DROP COLUMN "credit";
ALTER TABLE "user" DROP COLUMN "monthly_subscription";
DROP TABLE IF EXISTS "transaction";
ALTER TABLE "company" DROP COLUMN stripe_subscription_id;
ALTER TABLE "company" DROP COLUMN subscription_status;
