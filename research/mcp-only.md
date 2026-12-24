# OpenPolsia as an MCP only

Plan of 6 December 2026. OpenPolsia becomes one thing: an MCP server that a founder adds to their own Claude. No dashboard, no company AI. Every feature stays; what the dashboard showed moves into Claude (tools, MCP apps, skills), and what the company AI did moves into the founder's Claude (skills, Claude routines).

## Decisions (founder, 6 Dec)

- **MCP only, as soon as possible.** The dashboard and the company AI go. No feature is lost.
- **Company per session.** Signing in doesn't ask for a company. At the start of each MCP session, the connection works on the founder's most recently used company that is paid and active; a tool switches it.
- **Secrets by one-time link.** `uploadSecretLink` returns a URL. The founder opens it and pastes the value, or an agent sends it with curl. One use. The value never passes through the chat.
- **Approvals as cards, one by one.** A `pendingApprovals` MCP app shows the waiting cards one at a time: approve, edit or reject (swipe style).
- **Overview as an MCP app.** One view of the company: apps, visitors, sign-ups, revenue, what waits.
- **Platform fee by monthly revenue:** 20% up to €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above. The subscription stays.
- **The company AI stops on the day of the move** (accepted).
- **Existing users move at once** when this is built. `/dashboard` becomes one screen: "OpenPolsia moved to Claude", with an Add to Claude button.

## What replaces what

| Today (dashboard or company AI) | MCP only |
|---|---|
| Sign up, pick a company on the consent page | Sign in only. Per session: the latest paid and active company. `listCompanies`, `switchCompany` |
| New company: an idea or an existing business (`/api/companies`, `public/new.html`) | `createCompany`, then the **start-my-business** skill |
| Setup tasks: business profile, growth plan, landing page, welcome email | **start-my-business** skill, done with the founder in their Claude |
| Chat with the company AI | The founder's own Claude |
| Founder emails the company address and the AI answers (`/inbound/founder-email`) | Event trigger to the founder's Claude routine (step 6); meanwhile the mail shows in `listMail` |
| Weekly founder update, weekly growth, daily email replies (routines) | Claude routines the **setup-routines** skill creates: weekly review, growth, answer email |
| The founder's own tasks and routines | `listTasks` keeps showing them; **setup-routines** turns each into a Claude routine |
| "Needs you" cards, decide and edit (`/cards`) | **pendingApprovals** MCP app, plus `decideCard` for clients without apps |
| Live Stripe approvals for apps, and the allowed and refused kinds (payments panel) | Cards in **pendingApprovals**; `stripeStatus` lists the rules, `stripeRule` allows or revokes one |
| Secrets card | `uploadSecretLink`, `listSecrets`, `deleteSecret`; `setSecret` with a value goes |
| Apps card, analytics, usage panel | **overview** MCP app (`overview` tool, text for clients without apps), `getAnalytics`, `appUsage` |
| Disable or enable an app (`/apps/:id/disable`) | `setAppEnabled` |
| Domain panel and guide (buy, connect, DNS steps) | `checkDomain`, `assignDomain`, `domainSteps` (the guide's steps as text) |
| Company mail domain (`mail-domain-routes`) | `setupMailDomain`, `mailDomainStatus` |
| Business section: name, slug, description | `updateCompany` (exists) |
| Make a company active (plan covers N companies, one swap a day) | `activateCompany` |
| Subscribe, billing portal, change the number of companies | `billing`: returns a Stripe Checkout or billing portal link |
| Stripe verification for live payments | `setupPayments` returns Stripe's own onboarding link (not a card) |
| Delete a company (`/destroy`) | `deleteCompany`, twice: the first call lists what goes and gives a code, the second deletes after the founder's yes in the chat; 7 days to undo (`restoreFromTrash`) |
| MCP connections list and revoke (agents panel) | `listConnections`, `revokeConnection` |
| Documents, trash, repos | Existing tools (`readFile`, `uploadLink`, `listTrash`, repo tools) |
| Uploading files and folders from the founder's computer | **uploadFiles** MCP app: a drop zone in the chat (`src/mcp-upload-files.ts`, `PUT /mcp/upload-files/<path>` with a 60-minute token only the view sees); `uploadLink` and curl where there is a shell |
| AI tools missing from the MCP: `generateImage`, `restoreAppDb`, `deleteRepo` | Added to the MCP. `webSearch`, `webFetch` and `justBash` aren't needed: Claude has its own |
| Support tasks run by the company AI (`support-tasks.ts`) | Support works through the admin API (read and app endpoints) |
| Evals of the company AI's prompt rules | The same evals, run against the skills |

## Steps

Each step is one PR that works on its own. Steps 1 to 7 come before the move; step 8 is the move; step 9 deletes.

1. **Sessions and companies.** The grant belongs to the user, not to one company. Each MCP session starts on the latest paid and active company: the latest active company if none is paid, and none if the user has no company yet. Add `listCompanies`, `switchCompany`, `createCompany`, `activateCompany`, `deleteCompany` (confirm link), `billing`. Remove the company choice from the consent page. Existing grants keep working on their company until reconnected.
2. **Secrets by link.** `uploadSecretLink(name)` returns a one-use URL, valid 15 minutes: GET shows a one-field page, PUT takes the value (curl). It uses the same checks and after-save step as the dashboard's secrets card. `setSecret` with a value goes.
3. **pendingApprovals app** (done: `src/mcp-apps.ts`, with step 4). An MCP app (UI resource) with one card at a time: approve, edit, reject. Card kinds: live Stripe requests from apps, reply drafts, posts and decisions proposed by routines. Plus `decideCard`, and `stripeRule` for the allowed and refused kinds.
4. **Overview app** (done). `overview`: apps (live, preview, visitors, sign-ups, errors), revenue this month with the fee tier, cards waiting, unread mail, domains, usage against limits. An MCP app, with the same data as text for clients without apps.
5. **Skills over MCP** (SEP-2640, `io.modelcontextprotocol/skills`): **start-my-business**, **weekly-review**, **grow**, **answer-email**, **launch** (offer, payment link), **setup-routines**. The company AI's prompt rules and routine texts move into them, plus server instructions that know the company's stage. The SDK (1.32.2) has no support yet, so `skills/list`, `skills/get` and the `skill://` resources are written in `src/mcp.ts`. First test one skill in Claude Code and the Desktop app's Code tab.
6. **Event triggers to Claude routines.** (Removed 24 Dec 2026, Raptor review: 0 triggers set, the last call 14 Dec; the daily ideas (setup-routines) are the one routine. A call to these tools gets a short "no longer available". Kept below as the record.) `setRoutineTrigger(events, url)`: OpenPolsia calls the founder's Claude routine on a new customer email, mail from the founder, a payment, a refund or dispute, a new sign-up or an app error. The token is stored as a secret. First check that routines started this way can use claude.ai connectors (open bug reports).
   What Anthropic's docs say (6 Dec 2026; [routines](https://code.claude.com/docs/en/routines), [fire API reference](https://platform.claude.com/docs/en/api/claude-code/routines-fire)):
   - **Endpoint:** `POST https://api.anthropic.com/v1/claude_code/routines/<trig_...>/fire`. The founder copies the URL and a token from the routine's API trigger at claude.ai/code/routines (web only; the token is shown once; Regenerate revokes the old one). There is no API to make one.
   - **Auth:** `Authorization: Bearer sk-ant-oat01-...`, a token for this one routine (it can only start it, no read access), plus `anthropic-version` (any from `2023-06-01`). The `anthropic-beta: experimental-cc-routine-2026-04-01` header is now optional. Experimental: shapes and limits may change.
   - **Body:** optional `{"text": "..."}`, up to 65,536 characters, not parsed. The run gets it inside a `<routine-fire-payload>` block marked as untrusted, so the routine's prompt must say to act on it. The answer is `{type: "routine_fire", claude_code_session_id, claude_code_session_url}`.
   - **Errors:** 400 (also when the routine is paused), 401, 403, 404, 429 with `Retry-After`, 500 (retry with backoff) and 503. There is no idempotency key: a retry can start a second session.
   - **Limits:** 30 starts an hour per routine (API, Run now and one-off re-arms together) and 100 API fires an hour per account. Runs use the founder's subscription like any session; past it, they need usage credits. The docs no longer give a number of runs a day per plan, so OpenPolsia sets its own: at most one run per event and company every 15 minutes, and per event and company a day 6 runs (email, sign-ups, errors: outsiders can cause them) or 10 (payments, refunds and disputes, founder email).
   - **Connectors:** API runs are full cloud sessions with the routine's connectors (all of the founder's by default). Connector traffic goes through Anthropic, so the environment's allowlist doesn't matter. The bug reports of connectors missing in triggered runs are closed: [#43168](https://github.com/anthropics/claude-code/issues/43168), [#44796](https://github.com/anthropics/claude-code/issues/44796), [#61223](https://github.com/anthropics/claude-code/issues/61223), [#87355](https://github.com/anthropics/claude-code/issues/87355), [#93050](https://github.com/anthropics/claude-code/issues/93050) (the last one closed in October). Two are still open: [#81044](https://github.com/anthropics/claude-code/issues/81044) (a connector shows connected but isn't in sessions) and [#104370](https://github.com/anthropics/claude-code/issues/104370) (a routine's connector list can't be edited or isn't applied). A run still counts as "Succeeded" when connector tools are missing, so the fire answer can't tell. Not tested yet with a real routine: `testRoutineTrigger` starts one, and the founder checks in the session that OpenPolsia's tools are there.
   Built: `src/routine-triggers.ts`, migration 0044. The token never goes through the chat: `setRoutineTrigger {events, url}` gives a one-time link (the `uploadSecretLink` mechanism) where the owner pastes it, or the agent PUTs it from stdin; one link can set one routine for several events. After the security review: the payload carries no text an outsider wrote except an email's sender address under `untrusted` (the run reads the mail with readMail, marked untrusted), the routine acts only on `event`, `ids`, `count` and `next`, email's `next` is draftReply (never sendMail), `founder_email` only for mail that passed DMARC; the triggers belong to the connection that set them (revoked with it, not fired once it isn't live); the daily caps are per event; a fire that started nothing gives its place back. Migration 0044 goes to the remote database before the deploy.
7. **The rest of the table:** `generateImage`, `restoreAppDb`, `deleteRepo`, `setAppEnabled`, `domainSteps`, `setupMailDomain`, `mailDomainStatus`, `listConnections`, `revokeConnection`. Also the tiered fee:
   - Best: the fee Stripe takes follows the month's revenue itself (a tiered rule in Stripe's platform pricing tool, or the fee set per payment). Otherwise Stripe's platform pricing keeps taking 20%, and in the first days of each month OpenPolsia refunds the difference for the past month per company (`/v1/application_fees/:id/refunds`, as refunds already do).
   - Tiers count like tax brackets: €150 in a month costs 20% × 100 + 10% × 50 = €25.
   - Update the terms and the pricing page.
8. **The move.**
   - `/dashboard` shows one screen: "OpenPolsia moved to Claude", Add to Claude, and links to billing and sign out.
   - `/` becomes the `/mcp` page.
   - The company AI stops: no chat, no AI runs from the alarm.
   - App crons, app hosting, mail, Stripe and analytics keep running.
9. **Delete** (done, PR "MCP only, step 9").
   - Gone: the company AI (`company-ai.ts` and its switch, `llm-operator.ts`, `chat-log.ts`, `chat-at.ts`, `routines.ts`, `routine-texts.ts`, `growth.ts`, `slots.ts`, `support-tasks.ts`, `admin-run.ts`, `bash-sandbox.ts`, `bash-routes.ts`, the guarded fetch in `net-guard.ts`), its prompt sections, `requestSecret`, the founder-email turn, the AI health check and the AI, Parallel and task lines in the daily report and `/admin/metrics` (past AI cost stays in its weeks' cost), `/admin/ai-activity`, `/admin/api/task-outcomes`, and `opadmin.sh` chat, task and eval.
   - Gone: the old dashboard pages, the generic `/api/company/:id/*` proxy and the company DO routes only it reached (`/data`, `/secrets`, `/cards`, `/trash`, `/repos`, `/sse`, `/documents`, `GET /emails`, `/app-rollback`, `/analytics`, `/usage`, `/files-changed`, `/stats`), the dashboard's files route, `/api/companies` (GET, POST, activate, DELETE), billing checkout and update-quantity, the Stripe rules route and the company-scoped grant revoke.
   - The MCP's tools moved to `src/tools/` first (`companyTools`, `MCP_TOOL_NAMES`); `tools/list` was the same 64 tools before and after. The document rules are in `doc-store.ts`, the internal log in `chat-note.ts`.
   - Dependencies gone: `@ai-sdk/anthropic`, `just-bash`. `ai` stays (the tools), `zod` comes with it.
   - Kept: `/dashboard` (the moved screen), `/dashboard/:id/domain` and its domain and mail-domain routes, the billing portal, Stripe onboarding, the user's grant revoke, the repos host, the admin API (with the eval company endpoints and `scripts/evals/skill-*.json`).
   - Left to do:
     - The eval runner (`scripts/eval.mjs`) went with the admin chat it drove; the skill scenarios and `scenario.mjs` stay; `scripts/evals/run.mjs` runs them with Claude Code as the founder's Claude.
     - `/app-serve` (`forwardToApp`, `serveFromWorker`): only the company AI's bash called it; still served, tested in `app-edge-test`.
     - The AI's Stripe keys (`AI_HOLDER`, `AI_LIVE_HOLDER`, `aiKey`) stay: `stripeRead` and `stripeWrite` use them.
     - `listTasks` still reads the old task table, for setup-routines.
   - Unused storage, not dropped (no migration):
     - D1 tables: `ai_slot`, `task_event`.
     - D1 columns: `user_billing.task_credits` and `tasks_used` (only the admin API and eval setup read or set them), the token columns of `usage_event` (`input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens`), `user.credit` and `user.monthlySubscription` (older still). Rows of kind `chat`, `task`, `task_failed`, `chat_failed`, `parallel_*` and `admin_chat`/`admin_task` in `usage_event` stay as history.
     - Company DO tables: `task` (read by `listTasks`, nothing writes it), `chat_message` (now only the internal log), `bash_net_log` (read by the admin API, nothing writes it), `company_secret_use` (read by `listSecrets`, nothing writes it), and the task columns (`recurrence`, `next_run_at`, `setup`, `routine`, `attempts`, `paused`, `source`, `scope`, `run_usage`, `delete_budget`).

## Risks

- **Desktop chat doesn't get skills from connectors.** Skills work in Claude Code and the Desktop app's Code tab. The landing page already says to open the Code tab. Later: a plugin for chat-only users.
- **Plans:** skills over MCP need Claude Pro, Max or Ultra (Team: an admin turns them on). The landing page says so.
- **Claude routines are a research preview:** the fire API is experimental, runs use the founder's subscription (hourly limits, no daily number in the docs any more), and connectors were missing in triggered runs until recently (step 6: closed reports, two open). Step 6 has `testRoutineTrigger` to check.
- **Existing users lose the company AI on the day of the move.** Their routines show in `listTasks`, and setup-routines recreates them in Claude.
