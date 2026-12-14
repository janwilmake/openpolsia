-- WhatsApp per company (src/capabilities/phone/whatsapp.ts), through
-- Twilio's WhatsApp Tech Provider program: the company's WhatsApp sender
-- in its own Twilio subaccount (phone_account), and when each contact
-- last wrote (WhatsApp's 24-hour window for free-form replies).
-- Additive only; the code tolerates these tables missing.

-- One sender per company. status: Twilio's sender status (CREATING,
-- ONLINE, OFFLINE, PENDING_VERIFICATION, VERIFYING, ONLINE:UPDATING,
-- TWILIO_REVIEW, DRAFT, STUBBED), or ours before and around it: signup
-- (the founder is in Meta's Embedded Signup), failed (Twilio refused the
-- registration; offline_reason says why), closed (the phone was closed).
-- signup_nonce: the SHA-256 of the sign-up page's state, single use, 60
-- minutes, bound to signup_user. otp_sealed: the code Meta texted to the
-- company's Twilio number during the sign-up (secrets.ts seal, name
-- "whatsapp:otp"), shown only on that founder's sign-up page.
CREATE TABLE IF NOT EXISTS whatsapp_sender (
  company_id TEXT PRIMARY KEY,
  account_sid TEXT,                  -- the company's Twilio subaccount (AC...)
  waba_id TEXT,                      -- the WhatsApp Business Account Meta's Embedded Signup gave
  sender_sid TEXT,                   -- Twilio's sender (XE...)
  number TEXT NOT NULL,              -- E.164, one of the company's phone_number rows
  status TEXT NOT NULL,
  display_name TEXT,
  quality_rating TEXT,               -- Meta's: GREEN | YELLOW | RED | UNKNOWN
  messaging_limit TEXT,              -- Meta's tier, e.g. TIER_250 (business-initiated a day)
  offline_reason TEXT,
  signup_nonce TEXT,
  signup_user TEXT,
  signup_at TEXT,
  otp_sealed TEXT,
  otp_at TEXT,
  last_error_code TEXT,              -- the last failed message's Twilio error code
  last_error_at TEXT,
  checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS whatsapp_sender_status ON whatsapp_sender (status);

-- A contact's last message to the company: free-form replies only within
-- 24 hours of it; outside, an approved template.
CREATE TABLE IF NOT EXISTS whatsapp_window (
  company_id TEXT NOT NULL,
  contact TEXT NOT NULL,             -- E.164
  last_inbound_at TEXT NOT NULL,
  PRIMARY KEY (company_id, contact)
);
