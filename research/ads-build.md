# Ads: what is built

The build of first-party ads, 8 December 2026. The research, the legal points and the reasons: research/ads.md (Firmkit company files). Code: `src/capabilities/ads/`; skill `run-ads`; migration `0081_ads.sql`; checks `node scripts/check.mjs ads`.

## In one paragraph

The founder's AI drafts a campaign, and the founder confirms it by a link. On confirmation we set the total cap aside from the founder's balance and make the campaign at the network, in our own ad account. Every 15 minutes we read the network's numbers. The campaign stops at its cap or end date. After it stops, the part it didn't use goes back to the balance. The founder never signs up at a network.

## One balance (20 December 2026, #830)

Ads are paid from the founder's normal balance (the wallet, `payments/wallet.ts`) and nothing else. The separate ad top-up (iDEAL, bank transfer, card) is gone; nobody ever paid through it. `ads-balance.ts`, migration `0083_ads_balance.sql`:
- **Paying** (`payCampaign`, at launch): the total cap (spend + 10%) leaves the wallet (`ads_balance`) and is reserved in `ad_balance_ledger`, in one D1 transaction that checks everything again. An `ad_topup` row `wallet:<campaign>` keeps what was taken and what went back. `campaignMoney` asks the same before the founder sees the confirm link.
- **What may pay**: credit the founder paid for, at least `ADS.holdDays` old, not expired, not held for apps; within the limit below; at most $5,000 held per founder; only accounts with the BV; not while a payment is disputed.
- **Back** (`returnUnused`, at close; `sweepUnused`, the cron, for what that missed): to the owner who paid, as the paid credit it was. None while frozen. An admin's correction stays for the next campaign.
- **VAT and the month's end**: VAT is paid once, when the credit is bought (`STRIPE_TAX`), for everything it buys; ads add none and get no invoice of their own (the purchase has it). In the first days of a month `closeMonth` fixes per campaign what ran (network cost and our fee: `ad_invoice`; `ad_invoice_line` is no longer written, its table waits for a migration that drops it), and the founder gets it by email (`reportMonth`).
- **Webhook** `/api/webhooks/ads-stripe`: the identity check and Stripe's early fraud warnings. Disputes of the balance's payments come with the wallet's webhook (`walletDispute`).
- **After the stores' review**: the `adBalance` tool's description and the server instructions still describe the old way (frozen meanwhile); `adBalance topup` answers that nothing needs a top-up.

## The confirm page and the founder's declarations (since PR B)

`ads-approval.ts`, migration `0084_ads_approval.sql`, texts from Firmkit company files: research/ads-terms-draft.md §4–5:
- **The page:**
  - names the seller (the BV, KvK), the price (network charge + 10%, at most the cap), "for [advertiser] · paid for by [BV]" and the ad-library notice;
  - has the declarations box, always required: own business, true, rights, not political (TTPA art. 7), not banned, job/housing/credit 18+, not sanctioned, not in Russia or Belarus;
  - has the consumer's "start now" box, required when the business has no registration number;
  - has the button "Confirm and pay up to $X".
- **The POST:** checks the boxes and stores them with the approval (`ad_approval`: what was shown, when, IP). The card's action refuses an approval without that record, for exactly that version.
- **The confirmation email:** sent at approval, with the lines, the declarations, the withdrawal information and the model form.
- **UK and Swiss consumers:** no ads (business customers only), enforced on the page, at the click and at the payment.
- **The banned list** is extended. A job, housing or credit ad (`category`) reaches all adults (18+).

## The fraud rules (since PR D)

`ads-risk.ts`, migration `0089_ads_risk.sql`, numbers in `ads-const.ts` (`AD_TIERS`, `AD_CARD_CAP`):
- **Tiers**, on top of `ADS` and checked at every launch (`ads` status shows them as `limits`):
  - Tier 0: not verified, held for a review, or banned. Nothing launches or resumes.
  - Tier 1: €20 a day per company (all its running daily budgets together), €200 open per founder.
  - Tier 2: €75 / €750, after 30 days and €150 of settled network spend.
  - Tier 3: €200 / €2,000, after 90 days and €1,000 settled.
  - Tiers 2 and 3 need no dispute ever and no rejected ad in 30 days. Days count from the ID check.
- **The limit** (`AD_CARD_CAP`): what ads may use of the balance in 120 days, because a card may have paid it and a card payment can be taken back that long: €50; €250 after 60 days without a dispute; €1,000 after 120 days and €500 settled. What comes back counts no more.
- **The person** (`ad_person_key`): their ID (document number, and name with date of birth), card fingerprints (live mode only) and their verified email, hashed with `ADS_PERSON_SECRET`. That secret must never be rotated: a new one unlinks every ban. Accounts that share a key are one person:
  - a ban (`ad_ban`) follows them: no launch or resume, and their identity check goes to a person;
  - so does a network's suspension: no new account at that network.
- **Automatic stops**: every campaign of the founder is paused and they drop to Tier 0 until an admin runs `hold-clear`. Admins and the founder get an email. The triggers:
  - a dispute (lost: a ban);
  - Stripe's early fraud warning on a payment for the balance;
  - a network's suspension or warning (admin `suspended` or `stop-founder`);
  - 2 rejected ads in 7 days.
- **One campaign paused**, with only support able to resume it (admin `resume`):
  - one rejected ad (the networks' review: Google's policy summary, Meta's `effective_status`, Snapchat's `review_status`, Microsoft's `EditorialStatus`);
  - spend over 1.5× the daily budget since the UTC day began.
- A sanctions hit freezes and pauses as before (PR C); a confirmed match is also a ban.
- Admin: `standing`, `hold-clear`, `stop-founder`, `ban`, `unban`; `GET /admin/api/ads` lists the holds and bans.

## Landing page, notices, reports (PR D part 2)

Migration `0090_ads_landing_notice.sql`.
- **Landing page** (`ads-landing.ts`):
  - When the founder clicks Confirm, the page's visible text is stored. A page that doesn't load (or isn't the company's own) blocks the approval, and the link stays unused.
  - While the campaign runs, the page is read hourly through the worker's own handler (`self-fetch.ts`: our hosts don't route back to us from a subrequest).
  - It is paused (`landing`) when, on two readings in a row an hour apart, fewer than 70% of its words are the same, a redirect leaves the company's pages, or the page is gone (404, 410). The company's pages: its addresses here and every verified domain of its. Our own company (`ADS_SHARED_ACCOUNT_COMPANY`) may also land on firmkit.ai itself (`ourSite`).
  - A timeout, 408, 429, 5xx, or a database error reading the company's domains is "not read now". A page with almost no text (drawn in the browser) is watched only for redirects and removal. Hidden text isn't counted; the page is asked for as a browser would.
  - At most 25 pages are read per tick, the longest unread first. The text is read in one pass over the page.
  - Admin paths read no pages: only the cron, with the worker's handler, does.
  - Back as approved, the founder may resume it. Admin `landing-accept {id}` takes the new page as the approved one.
- **Notices** (`ads-notice.ts`, `/report` on both brands, linked in the site footer):
  - The form has DSA art. 16(2)'s fields: what, where, why, name and email (not needed for CSAM), good faith. The notifier gets a receipt (only the hosts, nothing else they typed; at most 10 a day to one address, else the page says to write to support) and the admins an email with the campaigns it concerns.
  - A notice concerns the campaigns landing on the same site, by any of its addresses (each brand's apps domain, previews, its own live domains). The sites are kept with the notice when it is made, so renaming the company or removing a domain doesn't unlink it.
  - The receipt has a link to a Confirm button (a button, so mail scanners that open links don't confirm). Confirming proves a working mailbox: it lowers the risk that a competitor's report pauses ads, but doesn't remove it.
  - CSAM reports have no notifier to confirm: the admins get one email for all of them every 6 hours until they decide. Paused notices still undecided after a day: one reminder a day for all. A founder can't resume a campaign while a confirmed report about its page waits.
  - Undecided after 24 hours, a confirmed notice pauses those campaigns (`notice`; only support resumes; a reason that already holds them stays) and the business is told. An unconfirmed one only reminds the admins, once (anyone can file one).
  - While a notice waits, and for 180 days after one is upheld, no new campaign launches to that site.
  - A campaign launching when the notice pauses or stops: the notice is tried again next tick.
  - Admin `notice-decide {id, decision: pause|upheld|rejected, note}`: upheld stops them (a stop the network refuses is tried again each tick, and the admins are told); rejected restores the reason they had before (unless another report still holds them). Both sides get the decision and why, with support as the reply-to address; each business sees only the reported addresses on its own sites.
  - Hosted pages themselves: an admin decides by hand.
  - Limits: 5 reports a day per IP (an IPv6 address by its /64), 200 a day in all, and a honeypot field.
- **Reports**:
  - `ads report` gives the numbers per network: network cost, our fee, impressions, clicks, the account id. A month whose earlier row has no numbers (from before they were kept) names that campaign instead of counting it from zero. With `month` (YYYY-MM): the month's end less the month before's, from the month-end snapshots (`ad_campaign_period` now keeps the numbers too).
  - Days 2–10 of each month: an email to each company that ran ads, with last month per network and the link to Google's third-party policy (once: `ad_report`). It waits while a campaign's month-end numbers aren't read yet (until day 10, then names it). A send that fails twice isn't repeated by itself (it may have gone out): the admins are told.
- Snapchat: a total cap of at least $22, since Snap's lifetime cap is at least $20 at the network.

## Flow

1. `adCampaign` draft: network, countries, landing page (only the company's own pages: its live addresses here or its own domains), texts, keywords (Google), images (Google Performance Max, Meta, Snapchat) or videos (Meta, Snapchat), each with its SHA-256 kept (a file changed later isn't launched; a video is checked against the network's published specs at the draft), daily budget at the network, total cap including our fee. Each network's text limits are checked. The founder's AI attests that the ad isn't in a banned category. The company identity is required, because each ad names the business.
2. `adCampaign` propose: a card and a confirm link (one use, 15 minutes).
   - Only the founder's click approves it, never a tool call. The link is in `LINK_ONLY_ACTIONS`, and the card is owner-only.
   - The click approves exactly what the card said (the spec hash), for the owner who clicked, for 24 hours: a launch after that, or for another owner, makes it a draft again.
3. The click launches the campaign:
   - It reserves the total cap from the wallet, as one ledger row (`ads`, `ads:hold:<id>`), only when the available balance covers it.
   - It makes the account and the campaign at the network, every object PAUSED.
   - With `ADS_LIVE` on, the campaign is switched on. Otherwise it stays paused (reason "waiting") until we enable ads and the founder resumes it.
   - A campaign only an admin approved (admin `approve`, a test on our own company) is never switched on: `clickedApproval` asks for the owner's own approval of this version, at launch and at resume.
4. The 15-minute tick (`adsTick`):
   - It reads lifetime cost, impressions, clicks and conversions.
   - It records what the campaign used of the reservation: network cost + 10%, never more than reserved. What the network spends past that is ours (`overage_micros`).
   - It stops a campaign at its cap (6 hours of budget early, because networks report late) or at its end date.
   - It pauses campaigns when the kill switch is on, when `ADS_LIVE` is off, when the wallet goes below zero (after a refund or dispute), or when the network's numbers couldn't be read for 2 hours (nothing else would stop the spend).
   - The kill switch, `ADS_LIVE` off and a closed network pause before the numbers are read, so a failing report keeps nothing running.
   - **On and off, one rule** (`ads.ts`, `askOn` to `tellStillOn`, every network). The row says what must be true; the ticks make it so.
     - `active` (or `launching`): it may run. `paused`, `stopped`, `approved`: it must be off. A pause or stop writes that first and calls the network after. A refusal never puts the row back; the answer (`stillOn`) says it may still run and that we keep trying.
     - `ext.on`: it may be on at the network. Written before a call that switches it on (`ask <time>`), `on <time>` once answered. Only an off that the network confirmed, or its removal there, takes it away; while an on may still be on its way (under 15 minutes, no answer seen) the off is repeated.
     - Must be off and `ext.on` is there: each tick switches it off, also with the kill switch, and reads its spend. A stopped campaign is closed, and its rest given back, only without a refused off (a suspended account: after the settle wait; admin `close`: by hand). No `ext.on`: the network isn't asked again.
     - After every on, the row is read again: paused or stopped meanwhile, then off. A stopped campaign never comes back, so money given back can't pay for a resume.
     - `ext.refused` (the network's words) and `ext.told`: the admins get one email per network with every campaign it didn't switch off, at once for a new one, else every 6 hours.
     - `ext.due`: an off without an answer (the worker was cut off while the network hung). The tick sends the email before its first network call, from what the last tick left, and once more at its end.
     - `ext.off`: when an off was confirmed. A campaign that ran (`live`) with neither `ext.on` nor `ext.off` is from before these marks: it may be on, until one off is confirmed.
     - `ext.crossed`: a resume and an earlier off passed each other, so it is `active` here and maybe off there. The admin view says `mayBeOff`; pause and resume it. Nothing is switched on by itself.
     - Our own reasons for a pause (`OUR_PAUSE`: overspend, rejected, landing, a hold) stay when the founder or an admin pauses the campaign too.
     - The founder's emails about a pause never promise that nothing is spent (`STOPPING_TEXT`).
     - **First in every tick** (`switchOffFirst`): what must be off and may be on, before anything else, so a hanging network or a long queue can't keep `ADS_KILL` or a closed switch from a healthy one. What may not run is paused on its row in one statement, without a limit. Then the networks are asked side by side, one call at a time each. `ext.tried` is written before each call: the longest not tried goes first, also after a tick that was cut off, and of two ticks one asks.
     - Its bounds: Cloudflare ends a cron's worker after 15 minutes, and gives it 10,000 subrequests and 6 connections waiting for an answer, shared with the other jobs of that cron. So no new off after 4 minutes, at most 600 campaigns a tick (about 9 subrequests each). What is left goes first in the next tick; it is logged, and the admins are told.
     - Then the numbers, one campaign at a time until 10 minutes into the tick (at least 2 minutes): what ran first, then what never ran, the longest not tried (`ext.read`) first. No reviews are read with `ADS_KILL`. A hanging network can still delay another's numbers here, so its cap too.
     - `ext.was`: why a campaign was paused before finish-ad took it, so one cut off goes back to that. Unknown: the founder's pause.
   - Stop and pause win from a resume that is still on its way: they mark the row first, and the resume reads it again after switching on.
   - A company that changed owner: what the old owner paid for stops, and the rest goes back to them (also right away, in the transfer).
5. Stop: the campaign is switched off at the network. Three days later it is closed: the unused reservation goes back (`ads:release:<id>`) and the campaign is removed at the network. A campaign that never ran closes at once.
6. `ads` report: network cost and fee shown apart, the results, and the network's account id.

## Switches and numbers

- `ADS`: who may launch (`1`, or company ids or slugs). Prod: the Firmkit company's id only.
- `ADS_LIVE`: real spend. Off by default; on in production, where `ADS` names only our own company.
- `ADS_KILL`: the kill switch.
- `TIKTOK_ADS_OPEN`: TikTok open to founders, its campaigns may run. Unset.
- `ADS_FEE_BPS` = 1000: network spend + 10% (`ads-const.ts`). Each campaign keeps the fee it was approved with.
- `ADS` in `ads-const.ts` holds the limits:
  - per campaign: $1 to $200 a day, a total cap of $10 to $2,000;
  - per company: $2,000 reserved at once, 5 open campaigns, 10 launches a day;
  - platform-wide: $25,000 reserved at once, 10 new ad accounts a day;
  - before an ad goes live, the wallet must cover it without credit added in the last 3 days (cleared funds).

## Legal (from research/ads.md, Firmkit company files)

- **DSA Art. 26:**
  - Meta: the ad set gets `dsa_beneficiary` = the company identity's legal name and `dsa_payor` = Wilmake B.V.
  - Snapchat: the creative's `brand_name` is the business.
  - Google: shows the advertiser's verified name; advertiser verification has no API.
  - The payor is the BV (decided: research/ads-legal.md (Firmkit company files)).
- **Banned categories:** a prompt rule and an attestation (`notRestricted`), not a detector.
- **The confirm page** says:
  - the founder is the advertiser;
  - the cap is never exceeded;
  - the right of withdrawal ends once the service starts. **Wrong**: it ends only when a campaign has fully run; the new card, button and email are in Firmkit company files: research/ads-terms-draft.md.
- **Google's third-party policy:** the report gives the network's account id, and the network cost apart from our fee.

## Networks

| Network | Account | Status |
|---|---|---|
| Google Ads (`ads-google.ts`, API v26) | A client account per company under manager 634-655-5786 (`CreateCustomerClient`). The project has Basic access since 7 Dec 2026, which allows it (not tested live yet). When Google refuses it (Explorer access), the shared client account `GOOGLE_ADS_CUSTOMER_ID` is used, with campaigns named `fk:<slug>`. | A service account (`GOOGLE_ADS_SA_JSON`); no developer token (retired Sep 2026). Performance Max by default up to $50 a day (`automated`): Maximize conversions, one asset group with the approved texts, images and logo, keywords as search themes; Google's own text, final URL expansion and image edits opted out (its short videos of the approved assets stay). Otherwise a Search campaign, keywords, a responsive search ad. A new client account has no billing until it is set up. |
| Meta (`ads-meta.ts`, v27.0) | Our ad account `act_1943156289737653` (USD, the BV's portfolio "Wilmake B.V."; the currency is read from Meta), campaigns named `fk:<slug>`. | A system user token. Advantage+ audience by default up to $50 a day (youngest age 18 to 25, a hard limit); one ad per variation (up to 3). A video goes by our signed link (`file_url`, bound to the approved version of the file: its etag), is waited for until Meta processed it (the tick goes on for up to 6 hours, after the spend checks), and uses Meta's own thumbnail. Refused by Meta or not ready in 6 hours: the video deleted there, the campaign stopped (its reservation back) and the owner emailed the reason. Without our Facebook Page (`META_ADS_PAGE_ID`), only the campaign and ad set are made, and the campaign can't go live. |
| Snapchat (`ads-snap.ts`) | An ad account per company in our organization, as an agency for its client, in USD. | Our OAuth app; the refresh token comes from an admin's one-time sign-in (below). Without our Public Profile (`SNAP_ADS_PROFILE_ID`, allowlist pending), only the campaign and ad squad are made. A video goes in one upload up to 32 MB, else in parts; the creative waits until its media is READY. Refused by Snap: the campaign stopped as on Meta (Snap's API can't delete media; it stays unused in the account). |
| Microsoft (`ads-microsoft.ts`, REST v13) | Our account 189418403 (customer 255200947), for our own company only. An account per company needs Microsoft's Aggregator role. | An Entra app and a developer token. The refresh token comes from an admin's one-time sign-in (`/admin/api/ads/microsoft/connect`, back at `/api/ads/microsoft/callback`) and rolls on each refresh. A Search campaign, with countries from Microsoft's geo file. Numbers come from a summary report (a zipped CSV). |
| TikTok (`ads-tiktok.ts`, v1.3) | An ad account per company, made in our Business Center (`TIKTOK_ADS_BC_ID`), in its currency, with the industry `TIKTOK_ADS_INDUSTRY_ID`. Not for businesses in FR, BR, MX, CN or HK (TikTok wants their papers uploaded). | **Not open to founders, never run against TikTok** (section TikTok below). Our developer app (approved 28 Dec 2026); the access token comes from an admin's one-time sign-in and has no end date. Traffic: campaign, ad group, one video ad (our signed link, TikTok's cover), every object made `DISABLE`. |

An account in another currency (Meta's EUR) gets budgets sent in its currency and spend read back in dollars, at the ECB's rate of the day (`ads-fx.ts`, no margin on the rate).

## TikTok (28 Dec)

- **Switch.** Until `TIKTOK_ADS_OPEN` is `1`, founders see TikTok as not available, in the same words as before. Only the admin API (`/admin/api/ads/campaign`) can draft and make a campaign, and it stays paused, also with `ADS_LIVE` on (`pausedOnly` in `ad-network.ts`).
- **Objective: Traffic**, on `/campaign/create/`, `/adgroup/create/` and `/ad/create/`. From 1 January 2027 these refuse only Sales, App Promotion and (non-Search) Lead Generation. Upgraded Smart+ takes only those three, so it can't make a Traffic campaign, and those need a pixel (a scope we don't have).
- **Whose name the ad shows.** TikTok's docs: ad accounts made since 15 January 2026 can't use a made-up name (`CUSTOMIZED_USER`) on the TikTok placement. So the ad uses a TikTok account linked to the ad account in our Business Center (`BC_AUTH_TT`). Linking by API needs the Business Center asset scope, which we don't have: by hand, per ad account. The ad account only exists once a company's first campaign is launched, so that one is made without its ad and stays paused. Link the account, then admin `finish-ad {id}`: the ad is made on the same approved campaign (the same version and the same video bytes), `DISABLE`, and the campaign stays paused until it is resumed. More than one usable account linked: none is chosen, the ad waits. The chosen account's name is `showsAs` in the admin.
- **Money.** The Business Center is prepaid. `fund()` is the only code that calls `/bc/transfer/`, only when the core switches a campaign on. It checks again: `ADS_LIVE`, `ADS_KILL`, `TIKTOK_ADS_OPEN`, and in the one statement that writes its row in `ad_transfer` (migration 0221): switched on, approved as it is, its reservation in the ads ledger. It sends the reservation less our fee, once per campaign: the row's primary key is the campaign, and it is there before the call. States: `asked`, `sent`, `refused` (nothing moved; the next launch asks again), `lost`.
- **A lost answer** isn't sent again, and nothing more goes to that ad account until an admin looked in the Business Center (Finance, transactions) and settled it: `transfer-settle {id, moved: true|false}`. Stopping the campaign and proposing a new one doesn't solve it: a new campaign gets its own full transfer, a second one if the first did arrive.
- **Our money problems** (a balance too low, a refused transfer, a lost answer, another currency) go to `ADMIN_EMAILS`; the founder reads only that something on our side has to be settled.
- **What is left at TikTok**: `GET /admin/api/ads`, `transfers`: transferred, spent and left per company, also after a purge. What a campaign didn't spend is moved back by hand in the Business Center, and that isn't in these numbers.
- **Closed again**: with `TIKTOK_ADS_OPEN` unset, the tick pauses what runs on TikTok, before it reads the numbers.
- **Stop during a transfer**: a stop or pause while a resume's money is on its way wins: the row is read again after the transfer, and nothing is switched on. The money then stays in the ad account.
- **Waiting for a linked TikTok account**: an admin gets an email (at most once a day per campaign), and `GET /admin/api/ads` says `waitsFor`. After `finish-ad` nobody tells the founder yet; a campaign with a start date ahead starts on it by itself.
- **A transfer cut off while it was asked** (still `asked` after 15 minutes): the tick tells an admin to settle it.
- **The industry field**: `customer_info.industry` goes away by 1 February 2027 and becomes `industry_id`, with new numbers from `/bc/industry/get/`. Not changed yet: TikTok's SDK (Dec 2026) only knows `industry`, so where `industry_id` goes, whether it is text or a number, and whether both may be sent aren't certain. Read `/bc/industry/get/` once we are signed in, then change it and `TIKTOK_ADS_INDUSTRY_ID` together.
- **Youngest age**: 18, 25, 35, 45 or 55, TikTok's own groups; any other is refused at the draft.
- **Lost answers on creates**: the campaign and the ad group get our `request_id`, the same on a retry. The ad account and the ad have no such field in TikTok's SDK: a lost answer there can leave an unused ad account or a second disabled ad. Neither can spend.
- **Least budgets**: 20 a day and 50 in total at TikTok, in the ad account's currency ($20 and $55 with our fee, checked at the draft). A euro Business Center makes the least about €20 a day, which is all a Tier 1 founder may spend: a dollar one is easier.
- **Not verified** (the docs' pages can't be read by a program; taken from TikTok's own SDK, its help pages or third parties): how long the token lasts, the `video_cover_url` wait, a total campaign budget with a daily ad group budget, `request_id` on a transfer, a campaign and an ad group (that a repeat does nothing twice), whether `/identity/get/` lists only the TikTok accounts linked to that ad account or every one of our Business Center (then every company would see more than one, and no ad is made), and how TikTok wants the EU's payer and beneficiary (no API field found).

## Meta 2-tier (later)

The Marketing API makes at most 5 ad accounts per business, so for now every company runs in our one account. With 2-tier access, the adapter's `account()` would make a child business per company: with the founder's own Facebook login and Page, and paid from our credit line. Then it would make that child business's ad account, and campaigns would move there. Nothing else in the core changes.

## The networks' AI and variations (9 Dec)

From Firmkit company files: research/ads-competitors.md: small budgets have too little data to target by hand, so up to $50 a day (`ADS.automatedMaxDailyUsd`) the default is Google Performance Max and Meta Advantage+ audience (`spec.automated`; the AI sets `automated: false` for Search or a manual audience). The card says which, and what the network decides. 2 to 3 variations per ad (prompt rules in `run-ads` creatives.md). A daily routine (setup-routines "Ads daily") pauses only on clear waste and proposes one change a day as a card. Checks at the networks, 10 Dec (after #436 was deployed):
- **Google, `validate` on a Firmkit Performance Max draft** (Firmkit's logo, its home page as the landscape image, `ads/pmax-*.png`): refused, "Headline asset for a valid asset group is not enough", also with a headline of 15 characters or fewer. Google takes Performance Max's headlines and descriptions only as text assets made in a request before the Mutate (its own example: "repeated assets such as headlines and descriptions be created before the campaign"). The fix: `textAssets()` (ads-google.ts) makes them first, for `validate` too (they never serve or cost on their own). Not yet run against Google: `validate` again after the deploy; Maximize conversions without conversion tracking is still open until it passes. The drafts were purged; nothing was made at Google.
- **Meta, the paused test with Advantage+ and 3 ads**: not run. The admin `approve` launches through the founder's checks: Firmkit's owner was Tier 0 then (identity check not done). It is done since 19 December; from 21 December the normal balance pays for the test's $10 cap.

## Admin

- `GET /admin/api/ads`: everything at a glance.
- `POST /admin/api/ads/tick`: run the tick now.
- `POST /admin/api/ads/campaign`: tests on our own companies only. Actions: draft, approve (only for a company an admin owns), launch, finish-ad and transfer-settle (TikTok, above), validate (Google's `validateOnly`: Google checks the campaign; only Performance Max's text assets are made), pause, resume, stop, sync, close (without the 3-day wait), purge (a closed test row).
- Snap's, Microsoft's and TikTok's sign-in, once: open `/admin/api/ads/snapchat/connect` (or `/microsoft/connect`, `/tiktok/connect`) on openpolsia.com (TikTok: be signed in on firmkit.ai too, its only registered address), signed in as the admin with the passkey; with a bearer token, it answers the link. It goes to Snap and comes back at `/api/ads/snapchat/callback`. The token is stored sealed in `ad_network_token` and never shown.

## Open

- The fee (10%): Jan.
- The lawyer's and the accountant's answers: research/ads-legal.md (Firmkit company files). Its "Product changes" list is built, except that the money comes from the one balance (above).
- Billing for Google client accounts (each needs billing before it serves), our Facebook Page, Snap's Public Profile allowlist, TikTok's paused test (section TikTok).
