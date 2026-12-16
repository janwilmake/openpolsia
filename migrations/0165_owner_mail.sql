-- A company's incoming email also goes to its owner's own mailbox
-- (src/capabilities/email/owner-mail.ts), on for every company. Additive
-- only. Until it is applied nothing is forwarded to owners.
ALTER TABLE "company" ADD COLUMN owner_mail_off TEXT;   -- the user id of the owner who turned it off (a next owner starts with it on); NULL: on
