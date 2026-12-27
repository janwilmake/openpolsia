-- Calls in the browser (src/capabilities/phone/phone-browser-key.ts): what
-- signs the pages' short tokens, one row per phone account at Twilio, made at
-- its first token. By the account, not the company: a phone that moves to
-- another company keeps it, and one closed takes it along (closePhone).
-- key_secret_sealed: a standard API key of the subaccount, encrypted; no app
-- ever gets it. Empty: the key ended, and Twilio still has to delete it.
-- Additive only: until it is applied a page hears that calling in the
-- browser isn't available, and nothing is made at Twilio.
CREATE TABLE IF NOT EXISTS phone_browser (
  account_sid TEXT PRIMARY KEY,
  key_sid TEXT NOT NULL,
  key_secret_sealed TEXT NOT NULL,
  app_sid TEXT NOT NULL,               -- the TwiML app whose voice URL is /api/phone/<company>/_browser/live/voice
  created_at TEXT NOT NULL
);
