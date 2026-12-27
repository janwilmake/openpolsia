-- Texting US numbers: one registration per company, moved on by itself
-- (src/capabilities/phone/texting.ts, page /texting/register).
-- - facts_sealed: what the founder filled in (legal name, tax number,
--   address, representative) and the texts made from it, encrypted for the
--   company (secrets.ts); cleared once texting is live, from then on only
--   Twilio has it, or 90 days after the founder's last change.
-- - texts: once live, what the carriers read (description, opt-in, samples),
--   as the founder approved them. Empty before that.
-- - data: JSON for the run: the number, the fees agreed and paid, a paid call
--   that is under way (so a retry looks at Twilio first), what was told.
-- - lease, lease_until: the run that has it now; every write of a run asks for
--   its own lease, so two runs at once can't both pay.
--
-- Apply this before deploying the code that uses it.
CREATE TABLE IF NOT EXISTS phone_texting (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,             -- the owner who said yes to the price
  route TEXT NOT NULL,               -- local (A2P 10DLC) | tollfree (toll-free verification)
  state TEXT NOT NULL,               -- draft | working | wallet | fix | live
  step TEXT NOT NULL,                -- number | business | brand | campaign | review | done
  problem TEXT,                      -- state fix, wallet: what the founder must do, in plain words
  facts_sealed TEXT,
  texts TEXT NOT NULL DEFAULT '{}',
  data TEXT NOT NULL DEFAULT '{}',
  next_at TEXT NOT NULL,
  lease TEXT,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS phone_texting_due ON phone_texting (state, next_at);
