# Promises check: /terms, /privacy and the legal recipe against the code

8 Dec 2026. Sources: `public/terms.html` and `public/privacy.html` (served at /terms and /privacy, `src/worker.ts`), and `skills/launch/legal.md` (the founder's own pages). Each concrete promise, checked in the code.

## The table

| Promise | Where | Status | Code |
|---|---|---|---|
| You must be 18 or older | terms "Who may use it" | **Not → fixed**: now said under the consent form's Allow button, with links to the terms and privacy page | `connect-pages.ts` CONSENT_AGREE_HTML |
| 30 days' notice before a change that matters | terms §17, privacy "Changes" | **Not**: no way to email all users, no record of which version someone accepted; the terms changed about 10 times on 6–7 Dec | – |
| 30 days' notice before a price or fee rise | terms (plan, fees) | **Partly**: the fee switch keeps the old brackets for 30 days; the notice itself is a manual email (the pricing-change email in TODO) | `fee.ts`, `fee-tiers.ts` |
| 30 days' notice before we stop the service | terms "Your data" | **Not** (same mailer) | – |
| Sending is limited, "now 20 emails a day per company" | terms "Email" | **Partly**: 20/day is the assistant's own sends; app email 50/500 and newsletters 100/5,000 a day | `mail.ts:40`, `app-mail.ts:84`, `newsletter.ts:71` |
| Pausing sending after complaints or bounces | terms "Email" | **Backed**: app-mail pause and the shared breaker | `app-mail.ts` |
| Cold email: 20/day, one per address in 30 days, never after a no | terms | **Narrower since Dec 2026**: no cold email through us at all; someone who contacted the founder elsewhere can get one (`sendMail` contactedVia, 5 a day per company); never after a no. The terms' line needs new wording | `outreach.ts` |
| Unsubscribe in marketing email | terms | **Backed** (List-Unsubscribe, newsletter one-click) | `app-mail.ts`, `newsletter.ts` |
| Trash 7 days, then deleted | terms | **Backed** (a failed restore adds 7 days: "at least 7 days" is exact) | `trash.ts` |
| Deleting a company deletes its data at once | terms "Your data" | **Mostly**: documents, mail, secrets, apps, repos, analytics at once, files async with retry; phone closes within 15 min; `phone_compliance` rows and ads rows stay | `companies.ts:106-160` |
| Delete your account: email support | terms | **Backed → self-serve**: Delete account on the dashboard or `deleteAccount` (a confirm link emailed to the account, type the address); the page still says "email support" (wording below) | `account.ts` |
| Unused credit refunded when you close your account | terms "Wallet" | **Backed**: a day after an account deletion, to the payments it came from (not credit we gave) | `account.ts` refundWallet |
| Credit valid 24 months | terms | **Backed** | `wallet.ts` expireCredits |
| A failed auto-recharge turns it off and emails you | terms | **Backed** | `wallet-stripe.ts` |
| Live refunds: 3 a day, about €500 a day | terms | **Backed** | `stripe-proxy.ts` |
| 3-day trial; a failed payment drops to Free | terms | **Backed** | `stripe.ts`, `plan.ts` |
| Domain: renewal ~35 days before, auto-renew off + email on failure; released when the plan ends | terms | **Backed** | `domain-sales.ts`, `domains.ts` |
| Domain authorization code within 5 days | terms | **Partly (manual)**: a request alerts the owner | `domain-sales.ts` |
| Download your documents, files and repos | terms | **Backed**, one item at a time, and the account export (one JSON, link emailed) | readFile, fileLink, repoCloneLink, `account.ts` |
| Sessions stored with IP and browser (no period named) | privacy | **Partly → fixed**: expired sessions were never deleted; now 7 days after they end (daily cron) | `auth.ts` pruneSessions |
| Google access tokens not kept | privacy | **Backed** | `auth.ts` |
| Tool-call log 30 days, secrets masked | privacy | **Backed**; but the daily rollup (tool names per account per day) is kept with no limit | `mcp.ts`, `retention.ts` |
| Visits without cookies, totals 90 days; app logs 7 days | privacy | **Backed** (pruned on the company's daily upkeep alarm) | `analytics.ts`, `app-logs.ts` |
| op_src cookie 30 days; session cookie | privacy "Cookies" | **Partly**: also short functional cookies not named (repos, social invite, trial preview, admin step-up) | `repos-host.ts`, `social-team.ts`, `app-serve.ts` |
| Only hashed addresses on anti-abuse lists | privacy | **Partly**: platform lists are hashed; a company's own outreach rows keep the address (400 days) | `outreach.ts` |
| AI prompts not stored at the gateway | privacy | **Backed** | `app-ai-frontier.ts` |
| Admin access logged | privacy | **Backed** for the admin API (`admin_audit`) | `admin.ts` |
| Backups gone within ~30 days | privacy | **Can't check in code** (Cloudflare's point-in-time recovery; Resend, Stripe, Twilio keep their own) | – |
| Rights requests within a month | privacy | **Backed** for access, portability and erasure (self-serve); correction and objection by email | `account.ts` |
| Sub-processors list | privacy | **Partly**: Twilio (phone, live for paid companies) is missing; Cloudflare's calls/recordings (RealtimeKit) and Turnstile not named; ad networks not yet (ads gated to Firmkit) | `phone.ts`, `meet.ts`, `src/capabilities/ads/` |
| Breach notice | privacy "Your rights" | **Promised** since 11 Dec; the steps: [breach-runbook.md](breach-runbook.md) | – |
| Founder's pages: withdraw consent "by replying unsubscribe" | legal.md | **Partly → fixed** in the recipe: "the unsubscribe link in our emails, or by emailing" | `skills/launch/legal.md` |
| Founder's pages: OpenPolsia uses "Cloudflare and Resend" | legal.md | **Partly → fixed** in the recipe: adds Google sign-in, AI providers, Twilio, calls, from each app's openpolsia.json | `skills/launch/legal.md` |

## What to fix

Done in this PR (code and the recipe, not the live legal text):
- The consent page says the terms, the privacy page and 18+ under Allow.
- Expired sign-in sessions are deleted a week after they end.
- legal.md: the unsubscribe wording and the processors OpenPolsia uses.

Bigger, for later (one line each in TODO.md):
- A notice mailer and terms versions: email every account 30+ days before terms, price or fee changes; record the version each user accepted.
- ~~Account deletion and export~~: done, self-serve (`account.ts`, wording below).
- Company deletion: `phone_compliance` rows, and ads rows before ads open to other companies.
- A published DPA for founders (Art. 28), and the ad networks and the BV on the privacy page before ads open.

## Proposed wording for Jan (not live; terms changes need your OK and notice)

Privacy page:
- Sub-processors, new line: "Twilio: phone numbers, calls and texts, with recordings and transcriptions, for companies that turn phone on."
- Cloudflare's line, add: "calls and meetings with their recordings and transcripts (RealtimeKit), and bot checks on sign-up forms (Turnstile)".
- Sessions, add: "We delete them a week after they expire."
- "Tool-call log: 30 days." → "Tool-call log: 30 days; daily totals per account (which tools, no arguments) as long as the account."
- "we keep a hashed form of an email address, never the address itself" → "across companies we keep only a hashed form of an email address, never the address itself (a company's own list keeps the address, as part of its data)".
- "Copies in our providers' backups disappear within about 30 days." → "Copies in our database backups disappear within about 30 days. Resend, Stripe and Twilio keep what passed through them under their own retention rules."
- Cookies, add: "and a few short-lived cookies needed for single steps (repo access, colleague invites, preview checks), each at most a day."
- New under "How long we keep it": "Notices about your contract: a log of each one we emailed you (the address, when, whether it arrived) and which version of the terms you accepted, as long as your account exists." (the notice mailer, [notice-mailer.md](notice-mailer.md))
- New under "What we store": "Social accounts: the accounts you connect, their name, id and access tokens (encrypted), and the posts sent through them." and "Phone: numbers, calls and texts of companies that use phone, and the business and representative details a country's numbers require."

Terms:
- "Sending is limited (now 20 emails a day per company)." → "Sending is limited: now 20 emails a day per company from your assistant, more for app email and newsletters by plan."
- "stay in the trash for 7 days" (twice) → "stay in the trash for at least 7 days".

## Account export and deletion: proposed wording (not live)

Built 8 Dec 2026 (`src/platform/account.ts`): Export data and Delete account on the dashboard, and the tools `exportAccount` and `deleteAccount`. Both links go by email to the account's own address only, never to the agent. The live pages still describe the old way; proposed text:

Terms, "11. Deleting your data":
- "To delete your account, email support@firmkit.cc." → "To delete your account, use Delete account on your dashboard or ask your AI: we email you a link to confirm. It deletes every company you own and takes you out of other companies' teams. Your plan ends at the end of the period you paid for. Unused credit goes back to the card it came from within a few days (credit we gave you isn't paid out); your ad balance as the ads terms say. We keep invoices and payment records as the law requires. While an ad campaign runs or a payment is due, deleting waits until it is settled."

Terms, "12. Availability and changes":
- "documents, files and repos can be downloaded." → "documents, files and repos can be downloaded, and Export data on your dashboard emails you a copy of your account's data."

Privacy, "7. How long we keep it":
- "Your account: until you ask us to delete it." → "Your account: until you delete it (Delete account on your dashboard) or ask us to."
- New: "After you delete your account we keep a record that an account was deleted and when (its random id, not your email), and, as the law requires, invoices and payment records (7 years), ad identity and sanctions checks (5 years) and domain purchase records. In other companies' activity your email is replaced by "deleted account"."

Privacy, "9. Your rights":
- Before "Email jan@wilmake.com or support@firmkit.cc": "You can download a copy of your data (Export data on your dashboard, or ask your AI; the link comes by email, works 3 days and opens signed in) and delete your account yourself. For anything else,"

Not in the export (say so if asked): secret values and tokens, email bodies (the company's inbox has them), who is on a newsletter list (a count only), registrant contacts, sanctions screening results.
