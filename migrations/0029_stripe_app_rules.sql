-- Kinds of live requests the founder decided on for an app (stripe-tools.ts,
-- stripe-proxy.ts). A live app request that needs approval is refused and
-- its kind (method, path template and, in plain words, everything an
-- approval allows) asked about with at most one card. Additive only.

-- Allowed: that kind from that app goes through until the founder revokes
-- it in the Payments section (or the app is deleted)
CREATE TABLE IF NOT EXISTS stripe_app_rule (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  kind TEXT NOT NULL,                     -- approvalKind(): "POST /v1/refunds: refund any payment, ..."
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
-- One live rule per kind (approving twice at once adds one)
CREATE UNIQUE INDEX IF NOT EXISTS stripe_app_rule_live ON stripe_app_rule (company_id, app, kind) WHERE revoked_at IS NULL;

-- Refused: the founder said no, so the kind isn't asked about again until
-- `until`; the Payments section shows it with an Allow button
CREATE TABLE IF NOT EXISTS stripe_app_refusal (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  kind TEXT NOT NULL,
  until TEXT NOT NULL,
  UNIQUE (company_id, app, kind)
);
