-- The copies kept on the day of a move, now unused (Jan OK'd 8 Dec):
-- mail_domain_v1 (0064: one domain per company, before several) and
-- social_account_v1 (0060: one account per network, before team accounts;
-- its index social_account_owner goes with it). Every row was copied into
-- the new tables, nothing reads either, and no table points at them. The
-- code before this change only deleted from social_account_v1, ignoring
-- errors, so deploy and apply in either order.
DROP TABLE IF EXISTS mail_domain_v1;
DROP TABLE IF EXISTS social_account_v1;
