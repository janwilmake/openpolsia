# Notice mailer and terms versions

8 Dec 2026. /terms §16 and the privacy page promise an email at least 30 days before a change that matters. This is how it goes out, and how we record which terms version each user accepted. Code: `src/platform/notices.ts`, `src/platform/terms-versions.ts`, migration `0087_notices.sql`, checks `node scripts/check.mjs notices`.

**Nothing has been sent.** The first notice is the combined one below (pricing, ads terms, the move to the BV), due by **22 December 2026**. It waits for Jan's OK.

## Terms versions

- `terms_version`: one row per published version: an id (a date, `2027-02-01`), when it takes effect, the SHA-256 of `/terms` and `/privacy` as rendered for OpenPolsia, a note, and a link to its text. Versions never change; a new text is a new id.
- Publish: `scripts/opadmin.sh post /admin/api/terms '{"id":"2026-12-08","effectiveAt":"2026-12-08T00:00:00Z","url":"/terms"}'` hashes the live pages. A version that isn't live yet: add `"texts":{"terms":"…","privacy":"…"}` and a `url` where people can read it.
- `GET /admin/api/terms`: the versions, the one in force, whether the live pages still match it (`live.matchesInForce`: false means someone changed the text without publishing a version), and per version how many users accepted, were notified, and kept using the service after the date.
- `user_terms`, per user and version:
  - **accepted, consent**: Allow on the MCP consent page, right under "By allowing, you agree to the Terms and the Privacy policy". The version in force at that moment. Signing in to the dashboard alone records nothing (no agreement is shown there).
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
| `{{plan_companies_new}}`, `{{plan_monthly_new}}` | the $20 plan move (#221), superseded by pricing v3: not used by the draft below |
| `{{credit_usd}}` | **to add in notices.ts**: the early-builder credit, 2 months of their current monthly fee (`EARLY_BUILDER_MONTHS` × `{{plan_monthly_old}}`, e.g. $100); only in `{{#if paid}}` text |

Blocks: `{{#if paid_one}}…{{/if}}`, `{{#unless free}}…{{/unless}}`; flags `free`, `paid`, `paid_one`, `paid_many`, `firmkit`, `openpolsia`. A variant is brand × plan (`firmkit/paid_one`, …). Values go in after the markdown is rendered, so a name can't add a link. Text left in `[brackets]` (an unfilled "[fee date]") blocks the send.

**Steps** (admin token: `scripts/opadmin.sh login`):

1. `post /admin/api/notices/preview '{"subject":"…","body":"…"}'`: a dry run of a text, nothing stored.
2. `post /admin/api/notices '{"id":"terms-2027-02","subject":"…","body":"…","termsVersion":"2027-02-01"}'`: the draft (changeable until the first send).
3. `post /admin/api/notices/terms-2027-02/dry-run '{}'`: recipients, counts per brand and variant, excluded counts, one rendered email per variant, and the `hash`. `"list":true` adds every address.
4. `post /admin/api/notices/terms-2027-02/send '{"confirm":"<hash>","limit":50}'`, repeated until `"done":true` (about a minute per 50). The hash ties the send to the text that was reviewed.
5. Watch `GET /admin/api/notices` and `GET /admin/api/notices/<id>/log?status=bounced`.

**Safety:**
- One `notice_send` row per notice and user, claimed before the send: a retry or a second call never sends twice. Resend's `Idempotency-Key: notice:<id>:<user>` covers a crash between the send and the row's update (24 hours; an older unanswered claim is left for a person to check).
- A failed send is tried again on the next call, at most 3 times (a 5xx or network error only within the idempotency window; Resend's rate limit isn't a try). What is left after that comes back as `needsCheck` and the notice isn't `done`: check Resend's log, then send with `"retryUsers":["<user id>", …]` for the ones that didn't go out.
- One email a second, in the same slot as app email, so sign-in and alert mail keep the rest of Resend's rate; 50 per call; 3,000 a day (`caps.ts notice_email`).
- Nothing goes out while the shared circuit breaker is tripped.
- **The stop:** Resend's webhook marks each row delivered, bounced, complained, suppressed or dropped. At 5 hard bounces (and 2% of the sends) or 2 complaints (and 0.1%) since the last resume, the notice pauses and the owner gets an alert. `post /admin/api/notices/<id>/resume '{}'` starts the count again; `/pause` stops it by hand.
- The send log keeps the address, brand, variant, Resend id and outcome: the proof that the notice went out. It and `user_terms` stay with the account and go when the account is deleted (account deletion: TODO.md). The privacy page should say so: proposed line in [promises-check.md](promises-check.md).

## Draft: the combined notice (not approved)

From [pricing-v3.md](pricing-v3.md) (it replaces the $20 plan of [pricing-change-email.md](pricing-change-email.md)), [ads-terms-draft.md](ads-terms-draft.md), [move-to-bv.md](move-to-bv.md) and the wording in [promises-check.md](promises-check.md). Before sending, fill in the bracketed dates and publish the new terms at a link (`[new terms link]`) as version `2027-02-01`. The send refuses while brackets are left. Pricing v3 starts with the notice's date: `PRICING_V3_FROM` = `2027-02-01T00:00:00Z`.

Subject: `{{brand}}: new prices, ads, and a new company behind {{brand}}`

```
Hi {{first_name}},

Three changes to {{brand}}, all from 1 February 2027 unless a date says otherwise. You don't need to do anything.

**1. Companies are free**

- No more plan or trial: every company is free, as many as you like.
- What your companies use (hosting, AI, email from apps, calls) is paid from your usage wallet at our cost plus 10%. Every account gets $2 of it free a month.
- Paid things (apps with code, a phone number, ads, domains, email above 20 a day) need a card with auto-recharge, once. Your AI asks for it the first time. Your website and sign-up form stay free without one.
- With that card your AI can buy a domain or a phone number for you, up to $50 a purchase and $100 a month. Raising a limit takes your own click. You get a receipt for every purchase.
- Built a company for someone and handed it over? You get half of what we earn from it for 12 months, in your wallet.
- Our fee on your sales becomes a flat 10% of each payment, at least €0.30, with Stripe's own fees included, for payments from [fee date]. It was 20% of the first €100 a month and less above. Up to the end of [cap month], no month costs you more than the old fee would have.{{#if paid}}
- Your Company plan ends at the end of the period that runs on 1 February 2027. Nothing more is charged after that. We add {{credit_usd}} to your wallet: 2 months of your fee, as thanks for being early.{{/if}}
- Prices are shown without VAT.

**2. Ads**

- Your AI can run ads for your company on Google, Meta, Snapchat, Microsoft and TikTok. Wilmake B.V. sells them: you pay what the network charges plus 10%, from your company's ad balance, and every campaign waits for your approval. The new "Ads" section of the terms applies from your first approved campaign.
- Other changes to the terms: consumers keep the courts and the protection of the country they live in; liability is set out apart for businesses and consumers; a form to report illegal content on sites we host; usage credit doesn't pay for ads.
- The privacy page adds what we keep for ads (the identity check, campaigns, sanctions checks), names Twilio (phone) and Cloudflare's calls and bot checks, says sign-in sessions are deleted a week after they end, and that we keep a log of notices like this one.

**3. Wilmake B.V. runs {{brand}} from 1 February 2027**

Instead of W, the sole proprietorship. Same service, same people, same prices, same Stripe page. Your plan, your credit and your companies move as they are. Invoices from then on name Wilmake B.V.

Don't agree? Cancel before 1 February 2027 and we refund your unused credit. Otherwise, using {{brand}} after that date means you accept the new terms.

The new terms: [new terms link]. Prices: https://{{site}}/pricing. Questions: reply to this email.

You get this email because you have a {{brand}} account. It's about your contract, so it goes to everyone, also if you turned off our reminders.

Jan
{{brand}}
```
