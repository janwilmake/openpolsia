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

- **`2027-02-01-h`** (28 Dec 2026, for PR 1044): 2027-02-01-f, which is locked (in force and accepted), plus the texting form that opens filled in (privacy page only: "Company details" and "Registering to text US numbers"; both titles lose their old date): what the saved details hold more, that an owner's other companies use them, how long they stay, and the AI's draft the team can read and change. **No email to all users** (Jan, 28 Dec 2026): founders add the details or agree to saving them, and nothing goes to Twilio before their yes. **One condition:** a company that registered, or started a registration, for texting under -f gets a short email first (draft in PR 1045). So count those before the release (`phone_texting`, by state); the count isn't known on 28 Dec 2026. **Only in one release with #1044.** Its date, `PREFILL_TERMS` in `terms-versions.ts`, is a placeholder; notices-test fails until it is set and #1044's code is in the branch. At the release:

  1. Merge #1044's head into this branch (PR 1045), and main if it moved.
  2. Set `PREFILL_TERMS.effectiveAt` to now, in UTC, and the day in the "in force from" line of the two `-h` files. Push, wait for green. The day is in UTC: not live before 01:00 Dutch time (02:00 in summer), then set it again first, so the page never names a day it wasn't served.
  3. After Jan's release command for both, and with the count at 0 or those companies mailed: `ship.sh unhold 1044` and `ship.sh unhold 1045`, then `ship.sh "1045:merge"` alone. This branch has #1044's head, so it is one merge. Not `"1044:merge 1045"`: that can stop halfway, with #1044 on main without this text. A merge commit, not a squash: only then does GitHub mark #1044 as merged. Check that it does. Both must be unheld: ship.sh also looks at the PRs whose commits came along, after the merge.
  4. The way out, if it stops after the merge or #1044 gets on main without this text: `ship.sh hold 1044`. Nothing is released over it then, until `unhold`.
  5. Once live: `node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-h 2027-02-01-e` publishes -h, then -e again in place (its text changed too). It stops before it changes anything when that folder isn't the live commit, the site doesn't serve these texts word for word, or a version is locked with another text. `--check` only looks. Safe to run again.

- **`2027-02-01-i`** (28 Dec 2026): 2027-02-01-h, which is locked (in force and accepted), plus AI on companies' phones, turned on per company by its owner (`phone-ai-page.ts`): the terms' sections 2 and 7; on the privacy page what is kept of it, that OpenAI gets it, and how long OpenAI keeps it, said as OpenAI says it (-h promised 30 days for our own calls). **No email** (Jan, 28 Dec 2026): opt-in, off for everyone, and the owner agrees to the text first. The DPA's section 5 says the same: turning it on is the permission for that sub-processor. -g was this with a notice to everyone (PR 1031) and was never published. Its date is `PHONE_AI_TERMS` in `src/platform/phone-ai-terms.ts`; /security and Annex 3 list OpenAI from that day. At the release:

  1. Set `PHONE_AI_TERMS.effectiveAt` to now, in UTC, and the day in the "in force from" line of the two `-i` files (notices-test fails when they differ). Set "Last updated" in public/dpa.html and public/security.html to the release day too. Push, wait for green. The day is in UTC, as for -h.
  2. Migration 0217, then ship.
  3. Once live: `node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-i 2027-02-01-e` publishes -i, then -e again in place. Before that nobody can turn the AI on.
  4. Then `research/phone.md`, "Open it to every company".

- **`2027-02-01-j`** (29 Dec 2026): 2027-02-01-i, which is locked (in force and accepted), plus joining a company through its Claude organisation (auto-connect, live since #1058): a paragraph in the terms' section 3, and on the privacy page what Claude sends, what we keep, and that the address of who left a team is kept. **An email or not: Jan decides** (it describes what is live already; a company's owner turns it on). Its date is `AUTO_CONNECT_TERMS` in `src/platform/auto-connect-terms.ts`, and the "Last updated" of /dpa and /security is the same day. At the release:

  1. `node scripts/set-legal-date.mjs <now, in UTC>` sets it in all five files. Push, wait for green, ship.
  2. Once live: `node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-j 2027-02-01-e` publishes -j, then -e again in place.

- **`2027-02-01-k`** (30 Dec 2026): 2027-02-01-j, which is published, plus "Open call" in the privacy page's section 2: what we keep of who RSVPs for Jan's weekly open call (the Firmkit company's app `opencall`), who gets it and for how long. **No email**: it is only about people who fill in that form, and the form links to the privacy page. The terms change only in their version line and privacy link. Its date is `OPEN_CALL_TERMS` in `src/platform/terms-versions.ts`. At the release, before anyone gets the link to the RSVP page (the app itself is live since 30 Dec):

  1. The date is 31 Dec 2026, 12:00 UTC. Released on a later UTC day: set `OPEN_CALL_TERMS.effectiveAt` to now, in UTC, and the day in the "in force from" line of the two `-k` files (notices-test fails when they differ). Push, wait for green, ship.
  2. Once live: `node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-k 2027-02-01-e` publishes -k, then -e again in place.
  3. Then the link can go out. When the app keeps something else or longer, the text changes first (a new version once -k is locked).

- **`2027-02-01-l`** (1 Jan 2027): 2027-02-01-k, which is in force, plus who reads founders' public business pages on Instagram and Facebook for us: ScrapeCreators (Web Scraping Guy LLC, United States), in the privacy page's sections 2 and 5. **No email** (Jan, 1 Jan 2027): the page said already that we look at public business profiles after someone signs up; the company that reads them is new. The terms change in one line, under "Who pays" (Jan, 1 Jan 2027): who takes over a company needs no card to accept, and what needs a card pauses until they add one. Its date is `SOCIAL_LOOKUP_TERMS` in `src/platform/terms-versions.ts`. At the release:

  1. First the data agreement with ScrapeCreators, signed by both sides: it holds the Standard Contractual Clauses that section 5 names for data outside the EU.
  2. The handover without a card (PR 1106) is live, as the terms now say it.
  3. The date is 1 Jan 2027, 16:00 UTC. Released on a later UTC day (from 01:00 Dutch time): set `SOCIAL_LOOKUP_TERMS.effectiveAt` to now, in UTC, and the day in the "in force from" line of the two `-l` files (notices-test fails when they differ). Push, wait for green, ship.
  4. Once live: `node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-l 2027-02-01-e` publishes -l, then -e again in place.
  5. It covers our own look at founders' pages only. Reading pages for founders, as a feature, needs its own text and terms first.

- **`2027-02-01-m`** (2 Jan 2027): 2027-02-01-l, which is in force, plus one paragraph on the privacy page (section 5, "Your social accounts"): the comments and messages of a person's own X, Bluesky or Mastodon account come into the inbox of the companies they share it with, who reads them there, when it is on and when they go (Jan, 2 Jan 2027). The terms change only in their version line. **No email**: the person decides per company, and only somebody alone in a company has it on without a choice. Its date is `SHARED_INBOX_TERMS` in `src/platform/terms-versions.ts`. At the release:

  1. Released on a later UTC day than 2 Jan 2027: set `SHARED_INBOX_TERMS.effectiveAt` to then, and the day in the "in force from" line of the two `-m` files (notices-test fails when they differ).
  2. Once live: `node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-m 2027-02-01-e` publishes -m, then -e again in place.
  3. Reading these accounts opens in the same release (`src/capabilities/social/inbox-share.ts`; `PERSONAL_INBOX_COMPANIES` "none" closes it).

- **`2027-02-01-e`** (26 Dec 2026, its privacy page given -f's line on 27 Dec, -h's two paragraphs and -i's texts on 28 Dec, -j's on 29 Dec, -k's paragraph on 30 Dec, -l's lines on 1 Jan, -m's paragraph on 2 Jan): 2027-02-01-m plus the use of X, paid from the wallet at X's price + 10% (the terms' section 10; the privacy page differs only in its version line). **Without an email** (Jan, 28 Dec 2026): it was free, so by the sections on prices and on changes it would need one at least 30 days before, but only Jan's own X accounts are connected. **Look again if another user connects X before 1 February 2027**: then the notice "x-2027-02" below goes out first, and the date moves to at least 30 days after the send. Its date is `X_CHARGED` in `src/capabilities/social/x-price.ts`, where the charging starts too. If that moves, so does the date in the two files' "in force from" line, `public/docs.html` and `skills/grow/social.md` (x-costs-test names the ones that differ). Publish it with `scripts/publish-terms.mjs`, as -k above.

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

With "Only use providers with a data processing agreement" on, the two new sub-processors get none of that company's data until we have a signed data processing agreement with them, and the features of the three separate controllers stay off.

Object to one on reasonable data protection grounds? Reply before 16 January 2027. If we can't solve it, you can end the service before the change and we refund what you paid in advance for the time after it (https://{{site}}/dpa, section 5). The full list: https://{{site}}/security#subprocessors

Questions? Just reply.

Jan
{{brand}}

This email is about your contract, so it also goes to you if you turned off our reminders.
```

## The notice: x-2027-02 (draft of 26 December 2026; not sent, and not needed as it stands)

For version `2027-02-01-e`. Jan decided on 28 December 2026 that this version starts without an email: only his own X accounts are connected. Kept for if another user connects X before then: first move `X_CHARGED` to at least 30 days after the send, and the dates here with it.

Subject: `{{brand}}: posting on X costs a little from 1 February 2027`

```
Hi {{first_name}},

X charges us for every post and every read. Until now we paid that for you. From 1 February 2027 it comes from your wallet, at X's price + 10%:

- A post on X: $0.0165
- A post with a link, or a quote: $0.22
- A reply to someone who mentions you: $0.011
- Reading a post's numbers, or a new mention: $0.0055. A new DM: $0.011
- The name of who wrote it: $0.011, once per person, again after 29 days

You see the price on each post before you approve it. If you let your AI approve its own posts (a posting rule), they go out at these prices without asking you; ask your AI to stop the rule if you don't want that. A post X refuses costs nothing. Reading your new mentions and DMs, with the names, costs at most $3 a month per company, and stops when your credit is used up. Reading never charges your card by itself.

The free $2 a month doesn't cover X, so posting there needs credit in your wallet: https://{{site}}/billing. Other networks stay free to post on. Don't use X? Then nothing changes for you.

The new terms: https://{{site}}/terms/2027-02-01-e. Don't agree? You can close your account before 1 February 2027: we refund the credit you paid for and didn't use. Using {{brand}} after that means you accept them.

Questions? Just reply.

Jan
```
