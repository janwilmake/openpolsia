# src/

- `worker.ts`: the entry (wrangler.json `main`): routes, cron, email, Durable Object exports.
- `platform/`: accounts (their export and deletion: `account.ts`), companies and their Durable Object, brands and hosts, plans, usage and caps, cards, secrets, trash, admin and monitoring, the weekly review's email and reminders, terms versions and the notice mailer (`terms-versions.ts`, `notices.ts`), /status and its incident history (`status.ts`, `incidents.ts`); `pages/` for the moved screen, guides, admin metrics.
- `mcp/`: the MCP server (OAuth, account, tools, skills, uploads, routine triggers, the agent trial: `mcp-trial.ts`); `tools/` the company tools, `mcp-apps/` the views, `pages/` consent and secret links.
- `capabilities/<name>/`: one folder per thing a company can do, each with its own `pages/`: `hosting` (apps and their runtime), `domains`, `email`, `payments` (Stripe, billing, the wallet), `git` (repos), `files`, `social`, `analytics`, `meet` (calls in apps on RealtimeKit: env.MEET, its webhooks and notes), `phone` (Twilio subaccounts, numbers, the webhook proxy, compliance), `ads` (first-party paid ads on our ad accounts: the core, one adapter per network, the tools, the admin routes and Snap sign-in).
- `*.d.ts`: typings for imports of `.html`, `.md`, `.png` and `node:zlib`.
