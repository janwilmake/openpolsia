-- Last time each kind of monitoring email was sent, to avoid repeats.
CREATE TABLE IF NOT EXISTS alert_log (
  kind TEXT PRIMARY KEY,
  last_sent TEXT NOT NULL
);
