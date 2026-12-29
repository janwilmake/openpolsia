-- Phone through Twilio's Ireland region (src/capabilities/phone/phone-region.ts,
-- research/phone.md "Ireland"). Additive only; nothing moves by applying it.
-- phone_region: one row per phone account at Twilio that can work in Ireland:
-- its auth token there, sealed for the account's SID (so a phone that moves to
-- another company keeps it, as phone_browser). No app ever gets it.
CREATE TABLE IF NOT EXISTS phone_region (
  account_sid TEXT PRIMARY KEY,
  auth_token_sealed TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- When we last changed the account's status at Twilio (paused, active):
  -- looked at again until it is what phone_account says. NULL: it is.
  -- "<time>|woken": made active by that look, which is done once
  status_at TEXT
);
-- Where each number's calls and texts are handled: NULL (the US) or 'ie1'.
ALTER TABLE phone_number ADD COLUMN voice_region TEXT;
ALTER TABLE phone_number ADD COLUMN text_region TEXT;
-- When that last changed (Twilio takes up to 5 minutes to follow)
ALTER TABLE phone_number ADD COLUMN region_at TEXT;
-- A move that isn't finished: 'ie1' or 'us1', tried again every 15 minutes
ALTER TABLE phone_number ADD COLUMN region_due TEXT;
-- Its founder's choice for the texts: 'us1' keeps them in the US (Ireland can't
-- text +1 numbers), 'ie1'; NULL: decided at the move (phone-ireland.ts)
ALTER TABLE phone_number ADD COLUMN text_choice TEXT;
-- Who changes the number's region or addresses now: "<until, ISO>|<id>"
ALTER TABLE phone_number ADD COLUMN region_lock TEXT;
