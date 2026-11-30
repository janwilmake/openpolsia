-- Kinds of live requests the founder approved for an app (stripe-tools.ts,
-- stripe-proxy.ts). A live app request that needs approval is refused and
-- its kind (method, path template and why) asked about with at most one
-- card; once approved, requests of that kind from that app go through until
-- the founder revokes the rule in the Payments section. Additive only.
CREATE TABLE IF NOT EXISTS stripe_app_rule (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  kind TEXT NOT NULL,                     -- approvalKind(): "POST /v1/refunds: this request"
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS stripe_app_rule_kind ON stripe_app_rule (company_id, app, kind);
