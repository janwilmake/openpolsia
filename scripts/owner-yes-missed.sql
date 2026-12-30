-- Twice: right before the deploy, and right after it when
-- scripts/owner-yes-check.sql says eu_missed or dpa_missed for others.
-- Companies the version before made, or turned the switch on in, since
-- migration 0223. Before: the first run, so that they wait from the first
-- moment of the new version. Put a time (UTC, like 2026-12-31T10:00:00.000Z)
-- in place of :released_at: the time now before the deploy, the release's time
-- after it; later ones aren't touched. Running it again changes nothing. The
-- founder's own EU companies are left alone (:own_user_id, never in this
-- repo), and the founder changes neither switch between 0223 and the release.
UPDATE "company" SET outside_eu_waits_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE region = 'eu' AND outside_eu_at IS NULL AND outside_eu_waits_at IS NULL AND outside_eu_blocked_at IS NULL AND created_at < :released_at AND user_id <> :own_user_id
  AND NOT EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = "company".id AND a.action = 'company.blockOutsideEu');
UPDATE "company" SET dpa_waits_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE customer_data_at < :released_at AND dpa_waits_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = "company".id AND a.action = 'company.allowEmailAndSignIn');
