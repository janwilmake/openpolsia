-- Phone (src/capabilities/phone/, research/phone.md): one Twilio
-- subaccount per company, its numbers, what was charged to the wallet for
-- its usage, and its compliance records. Additive only.

-- One row per company that turned phone on. The auth token is sealed
-- (secrets.ts seal, name "phone:auth"), and so is the apps' restricted
-- key's secret ("phone:key"); the company DO reads them to build its apps'
-- env (phone-keys.ts).
CREATE TABLE IF NOT EXISTS phone_account (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,             -- the owner whose wallet pays
  account_sid TEXT UNIQUE,           -- the subaccount (AC...), once made
  auth_token_sealed TEXT,
  key_sid TEXT,                      -- the apps' restricted API key (SK...)
  key_secret_sealed TEXT,
  trigger_sid TEXT,                  -- the daily spend cap's usage trigger (UT...)
  dialing_set INTEGER NOT NULL DEFAULT 0, -- voice dialing permissions set (inheritance off, our countries)
  status TEXT NOT NULL,              -- setup | active | suspended | closed
  suspend_reason TEXT,               -- cap | wallet | plan | admin
  suspended_at TEXT,
  daily_cap_cents INTEGER NOT NULL DEFAULT 1000,
  warned_at TEXT,                    -- the last "phone paused" email
  checked_at TEXT,                   -- today's spend last checked against the cap and the wallet
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS phone_account_status ON phone_account (status);

-- Numbers bought through the platform. paid_until: the monthly fee is
-- charged to the wallet up to here; release_after: unpaid (or the company
-- gone), released at Twilio at this time unless paid before.
CREATE TABLE IF NOT EXISTS phone_number (
  sid TEXT PRIMARY KEY,              -- PN...
  company_id TEXT NOT NULL,
  number TEXT NOT NULL,              -- E.164
  country TEXT NOT NULL,
  type TEXT NOT NULL,                -- local | mobile | tollfree
  app TEXT,                          -- the app its calls and texts go to
  monthly_micros INTEGER NOT NULL,
  paid_until TEXT NOT NULL,
  release_after TEXT,
  released_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS phone_number_company ON phone_number (company_id, released_at);
CREATE INDEX IF NOT EXISTS phone_number_due ON phone_number (released_at, paid_until);

-- Usage charged per company and UTC day (Twilio's usage records, less
-- the numbers' fees, which are charged monthly): a compare-and-set on
-- charged_micros with its ledger row, so a rerun never charges twice.
CREATE TABLE IF NOT EXISTS phone_usage_day (
  company_id TEXT NOT NULL,
  day TEXT NOT NULL,
  charged_micros INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, day)
);

-- Compliance records made at Twilio for a company (addresses, documents,
-- regulatory bundles, Trust Hub profile, SHAKEN/STIR, A2P 10DLC): the SID
-- and the last status seen; the facts themselves stay at Twilio.
CREATE TABLE IF NOT EXISTS phone_compliance (
  sid TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- address | document | bundle | end_user | profile | shaken | a2p_profile | brand | service | campaign
  label TEXT,                        -- e.g. "NL local business", the document type
  status TEXT,
  detail TEXT,                       -- JSON: what the founder needs to know (failure reasons, next step)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS phone_compliance_company ON phone_compliance (company_id, kind);
