# Notice mailer and terms versions

8 Dec 2026. /terms §16 and the privacy page promise an email at least 30 days before a change that matters. This is how it goes out, and how we record which terms version each user accepted. Code: `src/platform/notices.ts`, `src/platform/terms-versions.ts`, migration `0087_notices.sql`, checks `node scripts/check.mjs notices`.

**Sent: `move-subprocessors-2027-01`**, on 16 December 2026 (below: the move, the new sub-processors and separate controllers). **Not sent: `terms-2027-02`** (below, the prices); it must go out by 2 January 2027 (30 days before 1 February), and its own line on the move repeats the notice that is sent: drop it first. The send waits for Jan's go. The sale W → Wilmake B.V. was signed on 15 December 2026: new accounts are the BV's from 16 December 2026 01:00 Dutch time (`BV_FROM` 2026-12-16T00:00:00Z), older ones move on 16 January 2027 01:00 Dutch time (`BV_ALL_FROM` 2027-01-16T00:00:00Z). A notice of the move is refused before `BV_FROM` and, for accounts that move, from 17 December 00:00 UTC (fewer than 30 days).

## Terms versions

**The rule** (Jan, 9 Dec 2026): small edits (clarifications, a new sign-in option, anything not worse for users) go straight onto the live pages (and a scheduled version's pages) with a new "Last updated"; no version, no publish, git history is the archive. A version with a notice only for a change worse for users (fees, fewer rights, new data use). A version can be published again in place while nothing was sent (no user notified or accepted, no notice email claimed for it); after that it is locked.

- `terms_version`: one row per published version: an id (a date, `2027-02-01`), when it takes effect, the SHA-256 of `/terms` and `/privacy` as rendered for OpenPolsia, a note, and a link to its text. Locked once sent or accepted; a change after that is a new id.
- Publish: `scripts/opadmin.sh post /admin/api/terms '{"id":"2026-12-08","effectiveAt":"2026-12-08T00:00:00Z","url":"/terms"}'` hashes the live pages. A version that isn't live yet: add `"texts":{"terms":"…","privacy":"…"}` and a `url` where people can read it.
- A version written ahead: its pages in `public/terms-<id>.html` and `public/privacy-<id>.html`, listed in `SCHEDULED_VERSIONS` (`terms-versions.ts`) with its date. Readable at `/terms/<id>` and `/privacy/<id>` (both brands) at once; `/terms` and `/privacy` serve them from the date. Its pages hold only the text for that date (no plan or fee-bracket blocks, the dates written out), so they render the same before and after. Publish it with `texts` = the two files themselves (not the served pages: those are wrapped in the site's look, which changes), `url` = `/terms/<id>`, from the commit that is live. Edited before anything was sent: publish it again the same way, then check that the two hashes in the answer are `shasum -a 256` of the files:

```
jq -n --rawfile terms public/terms-2027-02-01.html --rawfile privacy public/privacy-2027-02-01.html \
  '{id:"2027-02-01",effectiveAt:"2027-02-01T00:00:00Z",url:"/terms/2027-02-01",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01.html public/privacy-2027-02-01.html
```

- `GET /admin/api/terms`: the versions, the one in force, and per version how many users accepted, were notified, and kept using the service after the date.
- `user_terms`, per user and version:
  - **accepted, consent**: Allow on the MCP consent page, right under "By allowing, you agree to the Terms, the Privacy policy and the DPA". The version in force at that moment. Signing in to the dashboard alone records nothing (no agreement is shown there).
  - **accepted, accept**: OK on the dashboard's line "New terms from 1 Feb 2027. Read · OK". Shown only to users who were notified of that version, until it takes effect.
  - **notified, notice**: the notice about that version was sent to them.
  - An accepted row never goes back to notified.
- **Existing users** (everyone from before this) have no accepted row. The notice records the new version as *notified*; under §16 ("If you keep using the service after that, you accept the new terms") using the service after the effective date is their acceptance. The report counts those (a connected agent used on or after the date); nothing extra is written. Explicit OK on the dashboard is optional and strongest for consumers.

## The notice

**Contractual, not marketing.** It goes to every user with an account, paying or not, including those who stopped our reminders (`weekly_review_stop`). It has no unsubscribe link and no List-Unsubscribe header. That stop is a separate flag; the notice never reads or changes it, so a marketing opt-out stays as it was. Legal basis: the contract (GDPR art. 6(1)(b)) and the terms' own notice clause.

**Who gets it:** every row in `user`, except eval users and agent-trial placeholders, addresses that aren't valid or are on a `.invalid` domain, and addresses on the platform's suppression list (hard bounces, complaints, Resend's suppressions): those are logged as `skipped`, without the address (the privacy page keeps such addresses hashed only), and not notified (they would only bounce or complain again). If the list can't be checked (unreadable, or `OUTREACH_HASH_KEY` missing), the send refuses. A deleted account has no row. Accounts made after a send get it on the next run (each run sends to whoever doesn't have it yet).

**From** the brand the user signed up on (`user.brand`): `Firmkit <noreply@openpolsia.com>` or `OpenPolsia <…>`, the brand's site in the links. Replies go to `jan@firmkit.cc` (or `replyTo`).

**Template** (markdown: paragraphs, `- ` lists, `**bold**`, `[text](https://…)`):

| Placeholder | Value |
|---|---|
| `{{first_name}}` | first word of the name if it is one plain word, else "there" |
| `{{brand}}`, `{{site}}`, `{{apps_domain}}` | Firmkit, firmkit.cc, firmkit.cloud (or OpenPolsia's) |
| `{{companies}}` | companies they own |
| `{{plan_companies}}`, `{{plan_monthly_old}}` | companies on their subscription, and its price now |
| `{{plan_companies_new}}`, `{{plan_monthly_new}}` | the $20 plan move (#221), superseded by pricing v3: not used by the notice below |
| `{{credit_usd}}` | pricing v3's credit when the plan ends: 2 months of their current monthly fee (`EARLY_BUILDER_MONTHS` × `{{plan_monthly_old}}`, e.g. $100); only in `{{#if paid}}` text |

Blocks: `{{#if paid_one}}…{{/if}}`, `{{#unless free}}…{{/unless}}`; flags `free`, `paid` (an active subscription: `paid_one` or `paid_many`), `paid_one`, `paid_many`, `unpaid` (a live subscription whose period isn't paid: past due, unpaid, incomplete, paused), `firmkit`, `openpolsia`, `moves` (the account was made under W, before `BV_FROM`: `entity.ts`). A text with `{{#if moves}}` is refused while `BV_FROM` is unset, and for accounts that move once fewer than 30 days are left. A variant is brand × plan (`firmkit/paid_one`, `openpolsia/unpaid`, …), with `/bv` behind it for accounts made under the BV. A trial counts as active in our records (`user_billing`), but v3 credits nothing for it; trials ended by 11 Dec (none start under v3). Values go in after the markdown is rendered, so a name can't add a link. Text left in `[brackets]` (an unfilled "[fee date]") blocks the send. The block must name the date in `BV_ALL_FROM`. Until that date a text that names the BV outside the block is refused, at saving and at the send.

**Steps** (admin token: `scripts/opadmin.sh login`):

1. `post /admin/api/notices/preview '{"subject":"…","body":"…"}'`: a dry run of a text, nothing stored.
2. `post /admin/api/notices '{"id":"terms-2027-02","subject":"…","body":"…","termsVersion":"2027-02-01"}'`: the draft (changeable until the first send).
3. `post /admin/api/notices/terms-2027-02/dry-run '{}'`: recipients, counts per brand and variant, excluded counts, one rendered email per variant, and the `hash`. `"list":true` adds every address.
4. `post /admin/api/notices/terms-2027-02/send '{"confirm":"<hash>","limit":50}'`, repeated until `"done":true` (about a minute per 50). The hash ties the send to the text that was reviewed and to its terms version's pages as published: publishing that version again, or changing `BV_FROM` or `BV_ALL_FROM`, needs a new dry run.
5. Watch `GET /admin/api/notices` and `GET /admin/api/notices/<id>/log?status=bounced`.

**Safety:**
- One `notice_send` row per notice and user, claimed before the send: a retry or a second call never sends twice. Resend's `Idempotency-Key: notice:<id>:<user>` covers a crash between the send and the row's update (24 hours; an older unanswered claim is left for a person to check).
- A failed send is tried again on the next call, at most 3 times (a 5xx or network error only within the idempotency window; Resend's rate limit isn't a try). What is left after that comes back as `needsCheck` and the notice isn't `done`: check Resend's log, then send with `"retryUsers":["<user id>", …]` for the ones that didn't go out.
- One after the other, each in one of the 6 slots a second that app email uses, so sign-in and alert mail keep the rest of Resend's rate; 50 per call; 3,000 a day (`caps.ts notice_email`).
- Nothing goes out while the shared circuit breaker is tripped.
- **The stop:** Resend's webhook marks each row delivered, bounced, complained, suppressed or dropped. At 5 hard bounces (and 2% of the sends) or 2 complaints (and 0.1%) since the last resume, the notice pauses and the owner gets an alert. `post /admin/api/notices/<id>/resume '{}'` starts the count again; `/pause` stops it by hand.
- The send log keeps the address, brand, variant, Resend id and outcome: the proof that the notice went out. It and `user_terms` stay with the account and go when the account is deleted (account deletion: TODO.md). The privacy page should say so: proposed line in Firmkit company files: research/promises-check.md.

## The notice: terms-2027-02 (approved by Jan 8 Dec 2026)

Jan's text of 8 Dec 2026, word for word, except "are free from today" → "are now free" (it goes out days later), `[new terms link]` filled with the brand's link, and one sentence added to the first bullet by Jan's decision of 8 Dec ("Credit you add stays valid for 12 months.": wallet credit 12 months, credit from before 1 Feb 2027 counted from then; `wallet.ts` WALLET.validMonths, validFrom), and the line on transcription (11 Dec 2026, Jan's price of cost + 10%; `usage.ts` MEET_LIST_PRICES). The new terms and privacy page are version `2027-02-01` (`public/terms-2027-02-01.html`, `public/privacy-2027-02-01.html`; readable at `/terms/2027-02-01` and `/privacy/2027-02-01` on both brands now, and served as `/terms` and `/privacy` from 1 Feb 2027, 00:00 UTC: `terms-versions.ts` SCHEDULED_VERSIONS). Effective date: 1 February 2027.

Changed on 12 December 2026 (the move has its own, earlier date: research/move-to-bv.md (Firmkit company files)): the BV's bullet became its own line with 15 January 2027, only for accounts that move; "Cancel before 1 February 2027 … after that date means you accept them" became "Cancel before the change … after it means you accept it", true for both dates. The line also says who sells what is bought before that date, and who holds the Stripe and phone accounts (the review of #471), so "Nothing else changes for you" became "The service stays the same". Also on 12 December 2026 (Jan: the flat fee starts that day): the line on the sales fee moved from the 1 February list to the top, with "now". The rest is as approved.

Added on 16 December 2026 (the reviews of #680 and #686: no separate notice needed), for Jan's OK: the line on "Where you are in getting started" (the privacy page of 2027-02-01). The draft stored as `terms-2027-02` must be saved again with it before the dry run.

**On the day** (signed 15 December 2026; admin token): deploy with `BV_FROM` = `2026-12-16T00:00:00Z`; publish the new sign-ups' version before that midnight (`post /admin/api/terms '{"id":"2026-12-16","effectiveAt":"2026-12-16T00:00:00Z","url":"/terms"}'`: it hashes the pages as they read from then) and `2027-02-01` again from the files; store the notice; after midnight the dry run; Jan says "send".

The plan sentence: `{{#if paid}}` is an active subscription (it paid for its period: pricing v3 credits it, `v3-subscribers.ts`) and carries the credit; a live subscription that isn't paid (past due, unpaid, incomplete, paused) gets the same sentence without the credit (`{{#if unpaid}}`): v3 cancels it at the period's end but credits nothing.

Subject: `{{brand}}: your companies are now free`

```
Hi {{first_name}},

Your companies on {{brand}} are now free, as many as you like.

Our fee on your sales is now 10% of each payment, at least €0.30, Stripe's fees included. Until the end of January no month costs more than the old fee.
{{#if moves}}
From 16 January 2027, Wilmake B.V. runs {{brand}}, instead of W (the sole proprietorship). Your contract and data move with it. What you buy from now on is sold by Wilmake B.V., which also already holds our Stripe and phone accounts. The service stays the same.
{{/if}}
From 1 February 2027:
- What your companies use (hosting, AI, calls, domains) is paid from your wallet at our cost + 10%. The first $2 a month is free. Credit you add stays valid for 12 months.
- Writing out a recorded call costs up to $0.0057 per recorded minute, however many people are in it. Now it is $0.0011 per person.
- Your AI can run ads for you: the network's price + 10%, and every campaign waits for your OK.
{{#if paid}}
Your Company plan stops at the end of the period that runs on 1 February 2027. Nothing more is charged after that, and we add {{credit_usd}} to your wallet as thanks.
{{/if}}{{#if unpaid}}
Your Company plan stops at the end of the period that runs on 1 February 2027. Nothing more is charged after that.
{{/if}}
The new terms: https://{{site}}/terms/2027-02-01. Don't agree? Cancel before the change and we refund your unused credit; using {{brand}} after it means you accept it.

The privacy page adds [where you are in getting started](https://{{site}}/privacy/2027-02-01): the first time you reached each step and the step you are on, to show you the next one.

Questions? Just reply.

Jan
{{brand}}

This email is about your contract, so it also goes to you if you turned off our reminders.
```

## The notice: move-subprocessors-2027-01 (sent 16 December 2026)

One email to every account (as above: not deleted, not an eval or trial user, a valid address, not suppressed). Two changes on the same date, 16 January 2027: the contract moves to Wilmake B.V. (only accounts made before `BV_FROM`: the `moves` block; the sale contract art. 9.1: cancel and get unused paid credit back), and the new providers: two new sub-processors with the right to object (DPA §5; the list from #658 as corrected in the DPA-in-terms PR: Deepgram dropped, as Cloudflare hosts its models on Workers AI under Cloudflare's DPA), and three separate controllers named for openness (no objection right needed: not sub-processors). No price change in it: that is `terms-2027-02`. Terms version `2026-12-16` (the live text that names both parties), so the send records the users as notified of it.

After the send: `listedFrom: "2027-01-16"` on the five rows in `subprocessor-list.ts` (unipile, whatsapp; microsoft-signin, google-apis, tiktok-ads). Unipile was taken off again on 18 December (it is off; `listedFrom: null`): turning it on needs a new notice.

Subject: `{{brand}}: changes on 16 January 2027`

```
Hi {{first_name}},
{{#if moves}}
**Your contract moves to Wilmake B.V.** From 16 January 2027, Wilmake B.V. runs {{brand}}, instead of W (my sole proprietorship). Your contract and data move with it. The move changes nothing else: your account, companies and credit stay as they are. What you buy from now on is already sold by Wilmake B.V., which also holds our Stripe and phone accounts. Don't want this? Close your account before 16 January 2027 and we refund the credit you paid for and didn't use.
{{/if}}
**New sub-processors.** From 16 January 2027, we add these for features your companies may use. A company that doesn't use the feature sends them nothing.
- **Unipile**: only for LinkedIn and Instagram accounts connected through it: the account's session, its messages, comments and posts (France; it connects through proxy providers, also outside the EU).
- **Meta (WhatsApp)**: WhatsApp messages, when a company turns WhatsApp on (US).

**New providers under their own terms.** Also from 16 January 2027, these work as separate controllers, not as our sub-processors:
- **Microsoft**: sign-in with Microsoft, yours and your apps' customers' (US).
- **Google** (Places, PageSpeed Insights, Search Console): the places searched, the pages measured, your own domain's search data (US).
- **TikTok**: only when a company runs ads there: the approved ads and the advertiser's name (US, Singapore).

With "This company holds customer data" on, the two new sub-processors get none of that company's data until we have a signed data processing agreement with them, and the features of the three separate controllers stay off.

Object to one on reasonable data protection grounds? Reply before 16 January 2027. If we can't solve it, you can end the service before the change and we refund what you paid in advance for the time after it (https://{{site}}/dpa, section 5). The full list: https://{{site}}/security#subprocessors

Questions? Just reply.

Jan
{{brand}}

This email is about your contract, so it also goes to you if you turned off our reminders.
```
