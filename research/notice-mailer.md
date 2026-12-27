# Notice mailer and terms versions

8 Dec 2026. /terms §16 and the privacy page promise an email at least 30 days before a change that matters. This is how it goes out, and how we record which terms version each user accepted. Code: `src/platform/notices.ts`, `src/platform/terms-versions.ts`, migration `0087_notices.sql`, checks `node scripts/check.mjs notices`.

**Sent: `move-subprocessors-2027-01`**, on 16 December 2026 (below: the move, the new sub-processors and separate controllers). **Not sent: `terms-2027-02`** (below: the prices, the old plans, and the move on an earlier day); Jan decided on 18 December that no notice is needed. The sale W → Wilmake B.V. was signed on 15 December 2026: new accounts are the BV's from 16 December 2026 01:00 Dutch time (`BV_FROM` 2026-12-16T00:00:00Z), older ones move on 21 December 2026 01:00 Dutch time (`BV_ALL_FROM` 2026-12-21T00:00:00Z; the sent notice said 16 January 2027, and its refund right runs until then: `LEAVE_BEFORE`). A notice of the move is refused before `BV_FROM` and, for accounts that move, from 17 December 00:00 UTC (fewer than 30 days).

## Terms versions

**The rule** (Jan, 9 Dec 2026): small edits (clarifications, a new sign-in option, anything not worse for users) go straight onto the live pages (and a scheduled version's pages) with a new "Last updated"; no version, no publish, git history is the archive. A version with a notice only for a change worse for users (fees, fewer rights, new data use). A version can be published again in place while nothing was sent (no user notified or accepted, no notice email claimed for it); after that it is locked.

- `terms_version`: one row per published version: an id (a date, `2027-02-01`), when it takes effect, the SHA-256 of `/terms` and `/privacy` as rendered for OpenPolsia, a note, and a link to its text. Locked once sent or accepted; a change after that is a new id.
- Publish: `scripts/opadmin.sh post /admin/api/terms '{"id":"2026-12-08","effectiveAt":"2026-12-08T00:00:00Z","url":"/terms"}'` hashes the live pages. A version that isn't live yet: add `"texts":{"terms":"…","privacy":"…"}` and a `url` where people can read it.
- A version written ahead: its pages in `public/terms-<id>.html` and `public/privacy-<id>.html`, listed in `SCHEDULED_VERSIONS` (`terms-versions.ts`) with its date. Readable at `/terms/<id>` and `/privacy/<id>` (both brands) at once; `/terms` and `/privacy` serve them from the date. Its pages hold only the text for that date (no plan or fee-bracket blocks, the dates written out), so they render the same before and after. Publish it with `texts` = the two files themselves (not the served pages: those are wrapped in the site's look, which changes), `url` = `/terms/<id>`, from the commit that is live. Edited before anything was sent: publish it again the same way, then check that the two hashes in the answer are `shasum -a 256` of the files:

```
jq -n --rawfile terms public/terms-2027-02-01.html --rawfile privacy public/privacy-2027-02-01.html \
  '{id:"2027-02-01",effectiveAt:"2026-12-21T00:00:00Z",url:"/terms/2027-02-01",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01.html public/privacy-2027-02-01.html
```

- **`2027-02-01-b`** (21 Dec 2026): 2027-02-01, which is locked (in force and accepted), plus Open Access (what pay-per-call apps keep, the key cookie, the card copy and receipt email of agents' top-ups). No notice: it describes an opt-in feature and /billing asks first (Jan's rule). In force just after the ship; publish it from the commit that is live, the same way, with its own id, date and files:

```
jq -n --rawfile terms public/terms-2027-02-01-b.html --rawfile privacy public/privacy-2027-02-01-b.html \
  '{id:"2027-02-01-b",effectiveAt:"2026-12-22T12:00:00Z",url:"/terms/2027-02-01-b",note:"2027-02-01 plus Open Access (no notice: an opt-in feature)",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01-b.html public/privacy-2027-02-01-b.html
```

- **`2027-02-01-c`** (22 Dec 2026): 2027-02-01-b plus Verified revenue (the privacy page's "Public revenue" item: what "Show revenue publicly" keeps and publishes). No notice: opt-in, the owner agrees to the text first. Its effectiveAt (2026-12-23T12:00:00Z) is a placeholder: set it to just after the ship in `terms-versions.ts`, the two files' "in force from" line, `scripts/notices-test.ts` and here, then publish it the same way:

```
jq -n --rawfile terms public/terms-2027-02-01-c.html --rawfile privacy public/privacy-2027-02-01-c.html \
  '{id:"2027-02-01-c",effectiveAt:"2026-12-23T12:00:00Z",url:"/terms/2027-02-01-c",note:"2027-02-01-b plus Verified revenue (no notice: an opt-in feature)",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01-c.html public/privacy-2027-02-01-c.html
```

- **`2027-02-01-d`** (25 Dec 2026): 2027-02-01-c plus orders in other companies' apps (the terms' "Orders in other apps" and its mention under "Confirm in the chat"; the privacy page's "Agents' top-ups" and "Confirm in the chat"). No notice: opt-in, codes for orders only go to people who agreed to the new line at the switch. Its date is `ORDER_TERMS.effectiveAt` in `src/platform/order-terms.ts`. Shipped after it, or on another day: set it there and in the two files' "in force from" line (notices-test fails when they differ), before the ship. Orders in other apps stay closed until it is published (`ordersOpen`). Publish it from the commit that is live:

```
jq -n --rawfile terms public/terms-2027-02-01-d.html --rawfile privacy public/privacy-2027-02-01-d.html \
  --arg at "$(grep -o 'effectiveAt: "[^"]*' src/platform/order-terms.ts | cut -d'"' -f2)" \
  '{id:"2027-02-01-d",effectiveAt:$at,url:"/terms/2027-02-01-d",note:"2027-02-01-c plus orders in other apps (no notice: an opt-in feature)",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01-d.html public/privacy-2027-02-01-d.html
```

- **`2027-02-01-f`** (27 Dec 2026): 2027-02-01-d (published, locked from its date) plus what measuring the setup plan keeps (`setup-measure.ts`): one line in "How long we keep it" (for each item ever in a company's setup plan, when it was planned, with its place and who chose it, done or dropped, and two 14-day totals around it of the company's visitors, form submissions and payments, how many and what they brought per currency; nothing about a visitor or customer; until the company is deleted), and where the page said otherwise (visitor totals: 90 days; per-payment data: to count the fee). Also "Texts from us" (added in place on 27 Dec, before it was in force or accepted; no notice: opt-in): the texts to founders who booked a call with us and ticked the box, in the privacy page's section 2 and its Twilio line, and in the terms' section 7. And "Registering to text US numbers" (section 2; #1013, added in place on 27 Dec, before it was in force or accepted; no notice: opt-in, and there before it opens): what the page of `src/capabilities/phone/texting-page.ts` asks, sends to Twilio, keeps and forgets. `/privacy` and every later version have the same paragraph (texting-test). And the "Cookies" section (#1017 and the PR after it, the same day; no notice: it says what is there already): every cookie our code sets, by name, `op_connect` before it is set, `op_start` gone; notices-test fails when code sets one that isn't named. And "Calls with us" (the same day; no notice: callers hear it before they speak with us; it also says that the number of someone who tells our AI they don't want calls is kept, `ai_no` in #1026): our own number records calls since 27 Dec (the Firmkit company's app `line`, folder `apps/phone`), in section 2, "How long we keep it" and the Cloudflare, Twilio and Anthropic lines; change `keepAudioDays`, `keepTextDays` or `recordNotice` there and these texts change too. It also says what happens once an AI answers or makes our own calls (add-phone's `ai.md`, with OpenAI directly), before we use one: keep `greeting` and `opening` in `ai-config.js` saying that it is an AI, and `putThrough` on. Other companies' calls aren't in it: they need the sub-processor notice first. The terms differ further only in their line under the title and their privacy link. **No notice** (Jan's yes, 27 Dec 2026): totals made from data we keep already, for the purpose the page names already (improving the product), seen only as totals across companies. Its date is `SETUP_MEASURE_TERMS` in `src/platform/measure-terms.ts`, where measuring starts too (nothing is written before it); moved: there and in the two files' "in force from" line (notices-test fails when they differ). Publish it from the commit that is live, before that date:

```
jq -n --rawfile terms public/terms-2027-02-01-f.html --rawfile privacy public/privacy-2027-02-01-f.html \
  --arg at "$(grep -o 'effectiveAt: "[^"]*' src/platform/measure-terms.ts | cut -d'"' -f2)" \
  '{id:"2027-02-01-f",effectiveAt:$at,url:"/terms/2027-02-01-f",note:"2027-02-01-d plus what measuring the setup plan keeps (no notice: totals from data kept already, to improve the product), the texts we send people who ticked the box (no notice: opt-in) and registering to text US numbers (no notice: opt-in)",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01-f.html public/privacy-2027-02-01-f.html
```

- **`2027-02-01-e`** (26 Dec 2026, its privacy page given -f's line on 27 Dec, before it was published): 2027-02-01-f plus the use of X, paid from the wallet at X's price + 10% (the terms' section 10; the privacy page differs only in its version line). **Without an email** (Jan, 27 Dec 2026): only his own X accounts are connected, so the price changes for nobody else. If another user connects X before it starts, look at this again: the sections on prices and on changes promise an email at least 30 days before. Its date is `X_CHARGED` in `src/capabilities/social/x-price.ts`, where the charging starts too. Moved: there, and the date in the two files' "in force from" line, `public/docs.html` and `skills/grow/social.md` (x-costs-test names the ones that differ). Publish it from the commit that is live:

```
jq -n --rawfile terms public/terms-2027-02-01-e.html --rawfile privacy public/privacy-2027-02-01-e.html \
  --arg at "$(grep -o 'X_CHARGED = { from: "[^"]*' src/capabilities/social/x-price.ts | cut -d'"' -f2)" \
  '{id:"2027-02-01-e",effectiveAt:$at,url:"/terms/2027-02-01-e",note:"2027-02-01-f plus the use of X, paid (no notice: only the owner has X connected)",texts:{terms:$terms,privacy:$privacy}}' > /tmp/terms.json
scripts/opadmin.sh post /admin/api/terms "$(cat /tmp/terms.json)"
shasum -a 256 public/terms-2027-02-01-e.html public/privacy-2027-02-01-e.html
```

- **`2027-02-01-g`** (27 Dec 2026, its date a placeholder): 2027-02-01-e plus an AI on companies' phones: OpenAI as our own sub-processor (the privacy page's "Phone" item and OpenAI line) and what the founder answers for (the terms' section 7, and "no AI of our own" in section 2). **With the notice** "phone-ai-openai" below. Its date: `PHONE_AI_TERMS` in `src/platform/phone-ai-terms.ts`, also the day OpenAI's row comes on /security and in the DPA's Annex 3. `/dpa` has its lines already, worded "once Annex 3 lists it".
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

Blocks: `{{#if moves}}…{{/if}}`, `{{#unless firmkit}}…{{/unless}}`; flags `firmkit`, `openpolsia`, `moves` (the account was made under W, before `BV_FROM`: `entity.ts`). A text with `{{#if moves}}` is refused while `BV_FROM` is unset, and for accounts that move once fewer than 30 days are left. A variant is the brand (`firmkit`), with `/bv` behind it for accounts made under the BV; sends before 18 December 2026 also have the old plan in it (`firmkit/free`). Values go in after the markdown is rendered, so a name can't add a link. Text left in `[brackets]` (an unfilled "[fee date]") blocks the send. The block must name the date in `BV_ALL_FROM`. Until that date a text that names the BV outside the block is refused, at saving and at the send.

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

## The notice: terms-2027-02 (approved by Jan 8 Dec 2026, changed 18 Dec 2026)

**Not sent, and not going to be** (Jan, 18 Dec 2026: "no notice needed"). Kept as the checked example of a notice. Jan's text of 8 December 2026 with, on 18 December:

- The prices and the move to Wilmake B.V. start on 21 December 2026, not on 1 February and 16 January 2027 (Jan: "just change it now", "lets do the bv, now"). The notice of 16 December promised a refund to who closes their account before 16 January 2027: that right stays, now for the prices too.
- The paragraphs about the old Company plan are gone, with the plan itself (and the template's flags for it).

The new terms and privacy page are version `2027-02-01` (the id is the date first planned; `terms-versions.ts` SCHEDULED_VERSIONS): readable at `/terms/2027-02-01` and `/privacy/2027-02-01`, and served as `/terms` and `/privacy` from 21 December 2026, 00:00 UTC.

**On the day** (admin token): deploy; publish `2027-02-01` again with the new date and texts.

Subject: `{{brand}}: your companies are now free`

```
Hi {{first_name}},

Your companies on {{brand}} are now free, as many as you like.

Our fee on your sales is now 10% of each payment, at least €0.30, Stripe's fees included. Until the end of January no month costs more than the old fee.
{{#if moves}}
From 21 December 2026, Wilmake B.V. runs {{brand}}, instead of W (my sole proprietorship). My last email said 16 January 2027: it is sooner. Your account, companies and credit stay as they are.
{{/if}}
From 21 December 2026:
- What your companies use (hosting, AI, calls, domains) is paid from your wallet at our cost + 10%. The first $2 a month is free. Credit you add stays valid for 12 months.
- Writing out a recorded call costs up to $0.0057 per recorded minute, however many people are in it. It was $0.0011 per person.
- Your AI can run ads for you: the network's price + 10%, and every campaign waits for your OK.

The new terms: https://{{site}}/terms/2027-02-01. Don't agree? Close your account before 16 January 2027 and we refund the credit you paid for and didn't use. Using {{brand}} after that means you accept them.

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

## The notice: phone-ai-openai (draft of 27 December 2026, not approved, not sent)

OpenAI as our sub-processor for an AI on companies' phones (#1025, #1026), and version `2027-02-01-g` of the terms and the privacy page. To every account, as the notice of 16 December: dpa.html section 5 promises each customer an email at least 30 days before. Every `[date]` is `PHONE_AI_TERMS` (`src/platform/phone-ai-terms.ts`, now a placeholder): at least 31 days after the last email is sent (30, and one of margin).

**Its own version, not -e.** The first send locks the version it names. -e starts on 1 February with the X prices, so with -e the notice must be out by 1 January, and -e could no longer be corrected. -g is -e plus the phone AI, so it starts after -e.

**Must be true before the send:** Jan's yes on the text; OpenAI's DPA signed in Wilmake B.V.'s name (then `dpa: true` for `openai-voice`); a good test on our own number; OpenAI's answer on what it stores of the tools' model (`research/phone-ai.md`, "What OpenAI keeps"); the text checked again against #1025 and #1026 as they went live. **After it:** `PHONE_AI_COMPANIES` names other companies only from the date.

**Order:** set the date in `phone-ai-terms.ts` and in the two files' "in force from" line; ship; publish `2027-02-01-g` (as above); fill `[date]`; draft, dry run, send. If the send slips, move the date first: both pages and the list row start by themselves on it.

Subject: `{{brand}}: AI on your company's phone from [date]`

```
Hi {{first_name}},

From [date], a company on {{brand}} can let an AI answer or make its phone calls. For this we add one sub-processor: **OpenAI** (US).

**Only for companies that turn it on.** It is off unless you switch it on. If you don't, nothing changes for you, and OpenAI gets nothing from your company's phone.

**What OpenAI gets if you do:** the sound of the calls the AI is on, what is said in them, and what your company tells the AI for the call. OpenAI doesn't train its models on it, and keeps it up to 30 days (longer if the law requires it, or to prevent harm). This goes through our own account at OpenAI.

**What you answer for if you do:** that people agreed to be called by an AI where the law asks for that, that the AI says it is an AI, and that your calls follow the calling rules of the country you call. This is new in section 7 of the terms.

**Do you object?** If you have reasonable data protection grounds, reply before [date]. If we can't solve it, you can end the service before that day, and we refund what you paid in advance for the time after it (https://{{site}}/dpa, section 5).

The new texts, from [date]: https://{{site}}/terms/2027-02-01-g and https://{{site}}/privacy/2027-02-01-g. If you keep using {{brand}} after that, you accept them.

Questions? Just reply.

Jan
{{brand}}

This email is about your contract, so it also goes to you if you turned off our reminders.
```

## The notice: x-2027-02 (draft of 26 December 2026, not sent)

**Not going to be sent** (Jan, 27 Dec 2026: only his own X accounts are connected). Kept in case another user connects X before 1 February 2027. For version `2027-02-01-e`.

Subject: `{{brand}}: posting on X costs a little from 1 February 2027`

```
Hi {{first_name}},

X charges us for every post and every read. Until now we paid that for you. From 1 February 2027 it comes from your wallet, at X's price + 10%:

- A post on X: $0.0165
- A post with a link, or a quote: $0.22
- A reply to someone who mentions you: $0.011
- Reading a post's numbers, or a new mention: $0.0055. A new DM: $0.011

You see the price on each post before you approve it. If you let your AI approve its own posts (a posting rule), they go out at these prices without asking you; ask your AI to stop the rule if you don't want that. A post X refuses costs nothing. Reading your new mentions and DMs costs at most $3 a month per company, and stops when your credit is used up. Reading never charges your card by itself.

The free $2 a month doesn't cover X, so posting there needs credit in your wallet: https://{{site}}/billing. Other networks stay free to post on. Don't use X? Then nothing changes for you.

The new terms: https://{{site}}/terms/2027-02-01-e. Don't agree? You can close your account before 1 February 2027: we refund the credit you paid for and didn't use. Using {{brand}} after that means you accept them.

Questions? Just reply.

Jan
```
