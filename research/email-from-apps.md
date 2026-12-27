# Email from apps

Plan of 6 December 2026. What is left: [TODO.md](../TODO.md). Phase 1 is built (src/app-mail.ts, see "Built" below); Jan's decisions of 6 December are at the end.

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

**Changed 14 Dec 2026 (Jan):** preview mail goes to the real recipient, through every live check, with its own cap of 20 a day instead of the live daily limit (per minute and per recipient a preview counts live sends too, live doesn't count the preview's; no one-click unsubscribe to the founder or team); an address on example.com (RFC 2606/6761 names) is logged, not sent; the body stays kept. Apps see env.APP_ENV ("preview" or "production"). See src/capabilities/email/app-mail.ts.

**Limits** (reserved before the send, given back on failure, like `reserveMailQuota`):
- Per company per day, app mail separate from the AI's 20: free 50, paid 500 (`mail_quota` kind `app_mail`).
- Per recipient per company: 3 an hour, 10 a day. Stops sign-up bombing (a bot typing someone else's address into a sign-up form). The one exception: 10 an hour, 30 a day from the live app that a phone number of the company goes to, to the verified address of its owner or a member (their voicemails and texts). Such an address can also be typed into a form of that app, if it has one: then that owner or member gets at most 30 a day from it instead of 10. Nobody else ever gets more than 3 and 10. The answer names the limit that counted (`OpenPolsia-Recipient-Limit`), except on a repeated Idempotency-Key and when D1 couldn't be read.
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

## Built (phase 1)

As designed above, with Jan's decisions. Code: src/app-mail.ts (all of it, with the thresholds as constants), AppGateway and CompanyApps in src/apps.ts, the webhook in src/inbound-mail.ts, migration 0053_app_mail.sql, tests in scripts/app-mail-test.ts (`node scripts/check.mjs app-mail`).

- Apps: `"email": true` in openpolsia.json, then `fetch("https://api.resend.com/emails", …)` with `Bearer ${env.RESEND_KEY}`. The DO also checks that the app's deployed version asked for email (the placeholder is public knowledge).
- One recipient, no cc/bcc or scheduling; html and text at most 256 KB; attachments (Jan, 7 Dec): at most 3, together at most 2 MB decoded, base64 `content` only (never a `path` URL: nothing is fetched), names without folders or control characters (100 characters at most), types text/calendar (.ics), application/pdf, image/png, image/jpeg, text/plain and text/csv; preview copies keep them; each started MB bills as one more email; no control characters in the subject; only the X-Entity-Ref-ID header. From: always the company's address (or its verified own domain), the app's display name kept without `@ , ; : < > "`. Tags are ours.
- Preview: one copy to the founder's own address, subject `[Preview → visitor@x.com] …` and a line at the top of the body; at most 20 a day; the body is kept for `appEmailLog`. Eval companies: dry run.
- Every live email has `List-Unsubscribe` (one-click, RFC 8058) to `/unsubscribe/app-mail` on openpolsia.com (HMAC-signed per company and address); unsubscribing puts the address on the company's suppression list.
- No separate Resend account for platform mail (Jan): instead no company can push the shared account over Resend's limits:

| Control | Threshold | Effect |
|---|---|---|
| Per company, live, per UTC day | 500 paid, 50 free; half in the company's first 7 days; at most 100 until money was received (a saved card or a trial isn't enough) | 429 `daily_quota_exceeded` |
| One company's share | at most 25% of the account's average daily volume over 7 days, but always 500 a day | 429 `daily_quota_exceeded` |
| Per recipient (per company) | 3 an hour, 10 a day (the phone app to the owner or a member: 10 and 30, counted apart from the other apps'); addresses compared lowercase, without `+tag`, Gmail without dots (googlemail.com = gmail.com) | 429 `rate_limit_exceeded` |
| Per company per minute | 6 (3 in the company's first 7 days) | 429 `rate_limit_exceeded` |
| All companies' app email | 6 a second (D1 slots; a send waits up to 5 s for one), so platform mail keeps the rest of Resend's 10/s | 429, Retry-After 5; a 429 from Resend is tried once more after 1 s (platform mail too) |
| Outgoing requests | every app-mail call counts toward the app's daily fetch cap | 429 |
| Preview copies | 20 a day per company | 429 |
| Suppression (per company, by the same address key) | hard bounces, complaints, Resend's own suppressions, unsubscribes | 422 `suppressed`, nothing reaches Resend |
| Company auto-pause (live, last 7 days) | ≥ 8 people whose address bounced hard, and ≥ 5% of the people mailed; or ≥ 2 complaints and ≥ 0.1%. People are the different addresses of those 7 days, so the same good ones again hide nothing | live app email, newsletters and sendMail to sign-ups and people who made contact elsewhere paused (403); answers to people who wrote go on; founder card and email, owner alert; preview copies keep going. Only the owner unpauses (admin API), which forgives the counted events |
| All companies together (live app email, newsletters, company email; last 7 days) | 10 bounces and 3%, or 2 complaints and 0.08% | owner alert, once a day |
| Circuit breaker (the same email) | ≥ 25 hard bounces and ≥ 2% of the sends; or ≥ 5 complaints and ≥ 0.08% with ≥ 1,000 sent. Preview copies and platform mail don't count | first the companies that cause it are paused, worst first (≥ 8 bounces and over 2%; ≥ 2 complaints and over 0.08%), and their numbers are left out. Only if the rest is still over: all app email stops (503). One owner alert names them. Platform mail and answers never pass through it. Only the owner resets it |
| Kill switch | `APP_MAIL_OFF` var | all app email off |

Resend's own limits for comparison: bounces under 4%, complaints under 0.08%. Bounces with Resend's subType `Suppressed` (an address already on its list, nothing was sent) aren't counted. Bounces and complaints come from the webhook; live app sends are counted when they go out (app_mail_stat in D1). The account's own numbers (every email, from `email.sent` etc.) are kept for the share cap and the admin overview.

Also from the security review: display names lose full-width and compatibility forms (NFKC), zero-width and bidi characters, and can't contain "OpenPolsia" or "Firmkit"; two sends with one Idempotency-Key at once get 409 for the second; `appEmailLog` wraps recipients and errors as untrusted.

- Logs: `app_email` in the company DO (500 per app and environment, 14 days), one line per send in `appLogs`, `appEmailLog` for the agent (read-only), the emails a request sent in `testApp`'s answer.
- Billing: usage metric `emails`, $1 per 1,000, each email Resend sent (preview copies too).
- Admin: `GET /admin/api/app-mail` (breaker, account numbers, thresholds, which companies bounce, and `record`: each company's week and the step it would have in limits that grow with good sending, mail-record.ts; measuring only), `POST /admin/api/app-mail/breaker {on}`, `GET`/`POST /admin/api/company/:id/app-mail {paused, reason?}`.
- Resend dashboard: the existing webhook (`/webhooks/resend-inbound`, same secret) also subscribes to `email.sent`, `email.delivered`, `email.bounced`, `email.complained`, `email.suppressed` and `email.failed`.

## Built (phase 3, wave 7: newsletter)

src/capabilities/email/newsletter.ts (and newsletter-tools.ts), migration 0059 (company.postal_address), tests in scripts/newsletter-test.ts (`node scripts/check.mjs newsletter`). Jan's decisions of 6 December and the security review are in:

- The list is on once the company has a postal address (`updateCompany` postalAddress); before that a ticked box is only kept with the sign-up, so live forms from before don't start mailing.
- Sign-ups: a form's `newsletter` box (handleSignup; its wording in `consent`) asks; OpenPolsia sends the confirmation through app email (its limits, suppression, pause; preview: to the founder). One that hits a limit is tried again from the alarm (every 5 minutes, 5 times, within a day); the visitor reads "the email may take a few minutes". At most 3 confirmations a day per address across all companies (D1), none in the week after it unsubscribed, 30 an hour per company. Only confirmed subscribers are on the list. Proof without IP: asked and confirmed times, wording, form or page, ?ref. The confirm page has a button (link scanners don't confirm). No import.
- Turnstile: `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` (a brand's own: `_FIRMKIT`), off when unset. Checked only for a ticked box on an apps domain (our widget); the founder's own widget is never checked, and a failed check never refuses the sign-up, only the newsletter.
- Tools: `listSubscribers`, `draftNewsletter` (Markdown only: no html can hide the footer; the whole email under 90 KB so Gmail doesn't clip it), `sendToList` (test: to the founder; stop: ends a send; else a card, kind newsletter; only an approval sends, also the founder's agent's `decideCard`, by Jan's rule). A test of the exact version and the postal address come first; checks and card in one step.
- Sending: from `<slug>@openpolsia.app`, or the verified own domain. Approval queues at most the card's count; a company's first newsletter at most 500 (the rest: the next approved send). A slice first (10%, at least 1, at most 200), then 30 minutes; the rest only while the send stays under 5% hard bounces (at least 3) and 0.1% complaints (at least 2), checked again before every batch. Over them: stopped, and a card for the founder; really bad (20 bounces and 10%, or 5 complaints and 0.5%) also pauses the company's app email. Newsletter events (tag op_kind newsletter) suppress addresses but don't count toward app email's own absolute pause; the breaker counts them. A Resend batch a minute (100, 50 in the first week); a batch Resend refuses is split until the refused address fails alone. Per company a day free 100, paid 5,000 (half in the first week); all companies 20,000 a day.

## Phases

1. **Transactional** (the design above). Enough for sign-up confirmations, password resets, receipts, booking confirmations. ~3–4 days with tests (scripts/, like app-logs-test.ts).
2. ~~**Split platform mail out.**~~ Not done (Jan, 6 Dec): one Resend account, protected by the per-company controls and the circuit breaker of phase 1 instead.
3. **Broadcasts.** Lists in the company DO: `email_contact (list, address, status pending|confirmed|unsubscribed, consent_at, source, ip)`.
   - Sign-ups: `handleSignup` (src/app-runtime.ts) gains `list`: OpenPolsia sends the confirm mail itself (fixed template, company name), so apps can't skip double opt-in. No CSV import at first.
   - Sending: the AI drafts (`draftBroadcast`: list, subject, html), the founder approves a card on the dashboard. App code can't broadcast.
   - Every mail gets an unsubscribe link (link text "Unsubscribe") and `List-Unsubscribe` + `List-Unsubscribe-Post` headers; the endpoint on openpolsia.com (worker.ts, `/unsubscribe/<token>`, token = HMAC of company, list, address), GET shows a confirm button, POST unsubscribes.
   - Sent from a DO alarm in waves through the batch API: 10% first, then the rest only if that wave stays under 2% bounces and 0.05% complaints after 1 hour.
   - Own verified domain required (src/capabilities/email/mail-domain.ts, the card gate), so a newsletter's reputation is the company's, not openpolsia.app's.
   - Tools: `emailLists`, `draftBroadcast`, `broadcastStatus`.
4. **Later:** attachments, `/emails/batch` for apps, sending firmkit.cloud addresses (brand.ts), Resend Scale (1,000 domains) once own domains pass 8.

## Abuse controls before broadcast ships

- Per-company pause and the circuit breaker hold the account under Resend's limits (phase 1; no separate account for platform mail).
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

## Jan's decisions (6 December)

1. Limits OK: 50 app emails a day per company free, 500 paid; per recipient 3 an hour and 10 a day; one recipient per send; from the company address or its verified own domain.
2. Preview app mail goes to the founder's own address only, marked as a preview copy with the intended recipient.
3. No separate Resend account for platform mail: per-company bounce and complaint tracking, auto-pause well below Resend's limits, a circuit breaker for the whole account (platform mail never paused), a suppression list per company, and a cap on one company's share of the daily volume.
