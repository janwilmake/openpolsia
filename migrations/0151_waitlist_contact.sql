-- The waiting list's personal touch (src/platform/waitlist.ts): the phone
-- number someone left on the thank-you page so Jan can call them, with
-- their OK that the call may be recorded, and the
-- one welcome email from Jan and the one note to the admins per account.
-- Only theirs and the admins' (GET /admin/api/waitlist): in their export,
-- gone with their account. Additive only.
CREATE TABLE IF NOT EXISTS waitlist_contact (
  user_id TEXT PRIMARY KEY,
  phone TEXT,          -- as checked by waitlistPhone: digits, maybe a leading +; NULL: none
  phone_at TEXT,
  consented_at TEXT,   -- they ticked that the call may be recorded (required with a number)
  consent_text TEXT,   -- the checkbox exactly as they saw it, in their language
  welcome_at TEXT,     -- Jan's welcome email sent (claimed first: once per account)
  notified_at TEXT     -- the admins told of this sign-up
);
