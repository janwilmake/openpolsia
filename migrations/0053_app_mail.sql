-- Email from apps (src/app-mail.ts): the shared Resend account's numbers
-- and the circuit breaker for all app email.
--
-- app_mail_stat: per UTC day. scope 'account': every email of the Resend
-- account (OpenPolsia's own, the AI's and app email), from the Resend
-- webhook (email.sent, hard email.bounced, email.complained); scope 'apps':
-- live app email of all companies, sent counted when it goes out, bounced
-- and complained from the webhook. The breaker and each company's share of
-- the daily volume are read from here.
CREATE TABLE IF NOT EXISTS app_mail_stat (
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  bounced INTEGER NOT NULL DEFAULT 0,
  complained INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, scope)
);

-- One row while all app email is stopped: tripped by itself when the
-- account's bounce or complaint rate nears Resend's limits, or by the
-- owner; only the owner resets it (admin API). Platform and AI mail never
-- stop for it.
CREATE TABLE IF NOT EXISTS app_mail_breaker (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tripped_at TEXT NOT NULL,
  reason TEXT NOT NULL
);
