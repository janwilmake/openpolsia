# Email from apps

Plan of 6 December 2026. Roadmap item 2 in [ROADMAP.md](../ROADMAP.md) ("Email from apps"). Docs only; nothing built yet.

## Short answer

Like Stripe, but simpler: apps call **Resend's own API** (`POST https://api.resend.com/emails` with `env.RESEND_KEY`), and **AppGateway answers that call in-process**. No new host (`email.firmkit.cloud` isn't needed), no keys to mint: the gateway already knows the company and the app. Transactional mail first; broadcasts later, and only as a founder-approved send from the company's own domain, never from app code.

## What apps need

| | Transactional | Broadcast |
|---|---|---|
| Examples | Sign-up confirmation, password reset, login link, receipt, order and booking confirmation, contact-form copy | Newsletter, launch announcement, product update |
| Started by | One visitor's action | The founder or the AI |
| Recipients | 1 per send | A list (100s to 1000s) |
| Consent | Implied by the action | Double opt-in, unsubscribe in every mail (one click, RFC 8058) |
| From | Company address: `<slug>@openpolsia.app`, or own domain once verified | Own verified domain only |
| Risk to the shared domain | Low with per-recipient caps | High: this is where spam complaints come from |

## Today

- Only the AI sends (`sendMail`, src/tools/mail.ts → `sendCompanyEmail`, src/mail.ts): one recipient, plain text, 20 a day per company (`DAILY_EMAIL_LIMIT`, `mail_quota`).
- Apps can only bring their own Resend key as a secret (`{"secrets": ["RESEND_KEY"]}` is even the example in `parseAppSettings`, src/apps.ts). Not first-party.
- No outbound bounce or complaint handling at all: the Resend webhook (`/webhooks/resend-inbound`, src/inbound-mail.ts) only reads `email.received`.
- One Resend team for everything: platform mail (noreply@openpolsia.com), company mail, inbound, own domains (Pro: 10 domains).

Resend facts that shape the plan ([limits](https://resend.com/docs/knowledge-base/account-quotas-and-limits), [AUP](https://resend.com/legal/acceptable-use), [suppressions](https://resend.com/docs/dashboard/emails/email-suppressions), [pricing](https://resend.com/pricing)):
- Bounce rate under 4%, complaint rate under 0.08%, for the **whole team**. Above it: sending paused, or the account "shut down without warning". One bad app can stop every company's mail and our own sign-in mail.
- The suppression list (hard bounces, complaints) is team-wide: a complaint against company A also blocks company B's receipt to that person.
- Webhooks: `email.bounced`, `email.complained`, `email.suppressed`, `email.delivered`, `email.failed`; tags sent with an email come back in the event.
- $0.90 per 1,000 emails over the plan.

## Options

| | (a) Resend-identical API | (b) `env.EMAIL.send({...})` binding | (c1) Founder's own Resend key (today) | (c2) Cloudflare Email Service |
|---|---|---|---|---|
| How | App `fetch`es api.resend.com; AppGateway answers when the key is ours | RPC binding passed to the Worker Loader sandbox | Secret, plain outgoing fetch | `send_email` binding, Cloudflare's own sending |
| Effort | S–M: one route in AppGateway, ~300 lines | S: ~150 lines | none | M; second provider beside Resend (inbound, domains); check it is GA |
| LLM portability | Best: LLMs write Resend calls from memory; the code runs unchanged with a real Resend key elsewhere | Needs prompt text; locked to us | Best | Weak |
| First-party | Yes | Yes | No: sign-up at Resend, DNS, billing | Yes |
| Safety | Same controls as (b): all enforcement is server-side | Same | None of ours; their reputation, not ours | Same controls, our Cloudflare account at risk instead |

Safety, limits, from-address, suppression, logs and test mode are the same work for (a) and (b); only the call shape differs. (a) costs about a day more and buys portability and fewer wrong first tries by the AI.

**Recommendation: (a), in its simple form.** Not a copy of stripe-proxy.ts: no public host, no key table, one endpoint at first.

## Design (phase 1)

**Opt-in.** `apps/<app>/openpolsia.json` `"email": true` → `env.RESEND_KEY = "re_openpolsia"`, a fixed placeholder. It is worthless outside the sandbox: only AppGateway accepts it, and it knows company, app and environment from its props.
- src/apps.ts `parseAppSettings`: accept `"email"`; refuse `RESEND_KEY` in `"secrets"` together with it (like `PAYMENT_ENV_NAMES`, src/secrets.ts); change the example (there and in the `deployApp` description) to another name.
- src/apps.ts `deployApp` result: `email: {preview: "to the founder only", production: "sent", from: "<address>"}`.
- src/apps.ts build of the sandbox env (next to `paymentEnv`): add `RESEND_KEY`.
- Without `"email"`, a founder's own `RESEND_KEY` secret keeps working: the gateway passes any other key through as a normal outgoing fetch.

**The gateway route.** New src/app-mail.ts, called from `AppGateway.fetch` (src/apps.ts) before `outboundBlockReason`, when host is api.resend.com and the bearer is `re_openpolsia`. Add `env` (preview/production) to `GatewayProps`.
- Allowed: `POST /emails`. Later `POST /emails/batch` (each item checked) and `GET /emails/:id`. Everything else: a Resend-shaped 403 (`{"statusCode":403,"name":"restricted_api_key","message":"..."}`) that says why.
- Rewritten, named in an `OpenPolsia-Rewritten` header and in the log: `from` address → `mailIdentity` (src/mail.ts; the app's display name kept; `onboarding@resend.dev` from LLM code just works); `tags` → ours (`company`, `app`, `env`); open and click tracking off.
- Refused (422 `validation_error`): more than 1 `to`, any `cc`/`bcc`, `scheduled_at`, attachments (phase 2: one PDF ≤ 2 MB for invoices), html+text over 256 KB, `headers` outside a small allowlist (no `List-*`).
- `reply_to`: one address allowed (contact forms). Replies without it reach the company inbox, so the AI's email routine can answer a customer replying to a receipt.
- Sends through `sendCompanyEmail`'s Resend call (split out a raw `resendSend` in src/mail.ts) with `Idempotency-Key` passed through.

**Test mode (preview).** Preview mail is never sent outside. It is stored in the log with its full body, and one copy goes to the founder's own address (subject `[Preview → visitor@x.com] ...`), at most 20 a day. The agent reads the confirm link from `appEmailLog` and follows it in `testApp`. Eval companies: the same as preview (`mailDryRun`).

**Limits** (reserved before the send, given back on failure, like `reserveMailQuota`):
- Per company per day, app mail separate from the AI's 20: free 50, paid 500 (`mail_quota` kind `app_mail`).
- Per recipient per company: 3 an hour, 10 a day. Stops sign-up bombing (a bot typing someone else's address into a sign-up form).
- New companies: half the daily limit for the first 7 days.
- Billing: new metric `emails` in `USAGE_METRICS`/`USAGE_PRICES` (src/usage.ts), $1 per 1,000, via `usageBuffer` in the gateway; the $20 cap is 20,000 emails, far above the daily limit.

**Bounces and complaints.** Subscribe the existing Resend webhook to `email.bounced`, `email.complained`, `email.suppressed`, `email.delivered`, `email.failed`; dispatch by type in `handleResendInbound` (src/inbound-mail.ts) to the company DO named in the tags.
- `email_suppression (address, reason, app, at)` in the company DO: hard bounces and complaints. The gateway checks it before sending and answers 422 `suppressed`, so the app learns and nothing reaches Resend.
- Auto-pause app mail for the company (gateway answers 403 with the reason) at 2 complaints in 7 days, or over 5% hard bounces in the last 50 sends. A card for the founder ("app mail paused: why, what to fix"), an owner alert (src/owner-alert.ts). Only the owner unpauses (src/admin.ts).
- Global kill switch: `APP_MAIL_OFF` var.

**Logs and tools.**
- `app_email` in the company DO, a ring buffer per app and env like `app_log` (src/app-logs.ts): at, to, subject, status (sent, delivered, bounced, complained, suppressed, refused: why), resend id; body for preview only. Also one line in `appLogs` per send.
- Agent: `appEmailLog(app, env)` (src/apps.ts tools, src/mcp-tool-meta.ts `read`); `testApp` lists the emails a test sent.
- Dashboard: an "Email" fold next to Logs on the app card: sent today, bounces, complaints, last rows.
- Prompt: the `deployApp` description (src/apps.ts, which also uses `RESEND_KEY` as its secrets example) gets 3 lines: the opt-in, the fetch call, "preview mail goes to the founder".

## Phases

1. **Transactional** (the design above). Enough for sign-up confirmations, password resets, receipts, booking confirmations. ~3–4 days with tests (scripts/, like app-logs-test.ts).
2. **Split platform mail out.** A second Resend team only for noreply@openpolsia.com (`RESEND_PLATFORM_API_KEY` for `sendPlatformEmail`, src/mail.ts; openpolsia.com moved there, new DKIM). Then a paused company account never stops sign-in or alert mail. Small; do it before phase 3, ideally with phase 1.
3. **Broadcasts.** Lists in the company DO: `email_contact (list, address, status pending|confirmed|unsubscribed, consent_at, source, ip)`.
   - Sign-ups: `handleSignup` (src/app-runtime.ts) gains `list`: OpenPolsia sends the confirm mail itself (fixed template, company name), so apps can't skip double opt-in. No CSV import at first.
   - Sending: the AI drafts (`draftBroadcast`: list, subject, html), the founder approves a card on the dashboard. App code can't broadcast.
   - Every mail gets an unsubscribe link (link text "Unsubscribe") and `List-Unsubscribe` + `List-Unsubscribe-Post` headers; the endpoint on openpolsia.com (worker.ts, `/unsubscribe/<token>`, token = HMAC of company, list, address), GET shows a confirm button, POST unsubscribes.
   - Sent from a DO alarm in waves through the batch API: 10% first, then the rest only if that wave stays under 2% bounces and 0.05% complaints after 1 hour.
   - Own verified domain required (src/mail-domain.ts, Company plan), so a newsletter's reputation is the company's, not openpolsia.app's.
   - Tools: `emailLists`, `draftBroadcast`, `broadcastStatus`.
4. **Later:** attachments, `/emails/batch` for apps, sending firmkit.cloud addresses (brand.ts), Resend Scale (1,000 domains) once own domains pass 8.

## Abuse controls before broadcast ships

- Phase 2 done (platform mail isolated).
- Double opt-in enforced by OpenPolsia, consent stored per contact.
- Founder approval for every broadcast; first broadcast of a company at most 500 recipients, doubling per broadcast that stays clean.
- Wave sending with automatic stop on bounce/complaint rates.
- One-click unsubscribe in every mail; unsubscribed and suppressed addresses never sent again.
- Own domain only.
- Per-company auto-pause and the global kill switch (from phase 1) tested.
- Turnstile on sign-up forms (roadmap item 8) for lists, or a cap on pending confirmations per hour.

## Risks

- **Shared reputation.** One company's bad mail on openpolsia.app hurts all, and Resend's thresholds are per team. Phase 1's caps and auto-pause keep one app's damage small; broadcasts on own domains only.
- **Team-wide suppression.** A complaint against one company blocks that address for all companies. Accepted; rare for transactional mail.
- **Phishing from app code.** An app could send "reset your bank password" mail. 1 recipient per send and 500 a day limit the reach; complaints pause it. Content is not scanned (rates, not regexes).
- **Sign-up bombing.** Per-recipient caps (3/hour) bound it.
- **Resend outage or pause.** All company mail stops; the AI and the founder see `refused`/`failed` in the log. No second provider for now.
- **Cost.** At $0.90 per 1,000 it is minor; the daily limits bound it.

## Questions for Jan

1. Daily limits: free 50, paid 500 app mails? Free companies too, or paid only?
2. Preview copies to the founder's address, or only stored in the log?
3. Phase 2 (separate team for platform mail) now, together with phase 1?
