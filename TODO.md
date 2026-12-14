# TODO

What's left, by owner. Done items are deleted (git history and `research/` hold the details). Last updated 14 Dec 2026. ⏳ = waiting for an approval or a review (Jan's or another party's).

## Social (most urgent, Jan 14 Dec): posts, replies and DMs on every network, fully live

Distribution for founders. All of it is built (posts, the inbox: `socialInbox`, `replySocial`, approval cards); what's left are the networks' approvals and live tests.

| Network | Posts | Comments / DMs | Open |
|---|---|---|---|
| X | ✅ | ✅ mentions, replies (no DMs: X Chat is encrypted) | X app "Read and write" for images, one image post (Jan) |
| Bluesky, Mastodon | ✅ | ✅ incl. DMs | reconnect both accounts (Jan) |
| Telegram | ✅ | ✅ bot DMs, channel discussion | – |
| LinkedIn | ✅ personal | – | company pages: second app + Community Management API request (Jan; texts: Claude) |
| Instagram, Facebook, Threads | ❌ / Threads testers only | built, `META_INBOX` off | ⏳ one Meta app review for posting + inbox + "comment → DM" (Jan submits; texts, screencast script, test account: Claude); then the keys on prod (Claude) |
| WhatsApp | – | built | ⏳ Meta Tech Provider: BV verification, 2 videos, approve Twilio (Jan); `META_WA_APP_SECRET` |
| Google Business | ✅ updates (after access) | built: reviews + replies | ⏳ Google's Business Profile API access (applied); GBP client (Jan) |
| TikTok | private posts only | – | ⏳ TikTok audit (Jan submits; texts: Claude) |
| YouTube | ✅ up to 100 users, "unverified" | – | Google app verification (Jan; texts: Claude) |
| Pinterest | ❌ | – | app + Standard access with a demo video (Jan; script: Claude) |
| Unipile (own LinkedIn/IG/WhatsApp) | – | built, opt-in | Unipile account (paid) + key by link, one live test (Jan) |

- [ ] **Now** (Claude): every application ready to submit, one checklist per network in `docs/`; /works-with shows each network's real status; "content calendar" is done (scheduled posts + `listPosts`).
- [ ] After each approval (Claude): keys on prod, the switch on, one approved post and one reply per network from Firmkit's own accounts, then the founder skill and /social updated.

## Next time (Jan's priorities, in order)

1. **Finish moving Jan's own Cloudflare account** into Firmkit. Done: the uithub/forgithub long tail, screenless, 89 domain registrations (auto-renew kept per domain). Running (Claude): the 17 zones a Worker still serves, then the githus.com and shufflesite.com registrations; wilmake.com and janwilmake.com last. Clean-up: screenless's old worker, D1 and R2 after 10 Dec 22:00 UTC; the emptied R2 buckets (uithub-cache, chatcompletions, chatcompletions2) from 11 Dec. Staying on Cloudflare by choice: uithub.com, googllm.com, test.ambsearch.com (own live Stripe), the platform's own domains and workers; domains under 60 days old move once they may.
2. **Generate leads for a client** (details in Jan's private notes).
3. **Agency partners** (/for/agencies), not now: 29 builders who serve SMBs in Firmkit's `crm/leads/ai-native-builders.md`, nobody contacted.

## Ads (top priority): live on Google, Microsoft, Snapchat, Meta, TikTok by 31 Dec

The founder's AI runs ads on our ad accounts, paid from the wallet (network spend + 10%), each campaign approved on a card, with caps and a kill switch. The BV runs ads: ad accounts, payment methods and invoices in its name. Research: [ads.md](research/ads.md), build: [ads-build.md](research/ads-build.md). Legal, VAT and network rules: [ads-legal.md](research/ads-legal.md); draft terms: [ads-terms-draft.md](research/ads-terms-draft.md). The ad money goes through the BV's own Stripe account (submitted for activation 8 Dec; test keys on prod) as a per-company ad balance, not the usage wallet.

Google, Meta and TikTok need a separate ad account per advertiser. So the shared accounts (Google client 615-454-2647, Meta act_377489783302502, and Microsoft 189418403 until the Aggregator role) carry only Firmkit's own ads (`ADS_SHARED_ACCOUNT_COMPANY`). Snapchat already gets an ad account per company.

| Network | Have | Open |
|---|---|---|
| Google | MCC 634-655-5786, client 615-454-2647 with billing, adapter; paused live test passed 8 Dec (again after #307) | ⏳ Basic access (in review); client account per company after that |
| Meta | the BV's portfolio "Wilmake B.V.", app "Firmkit Ads BV", system user token, ad account act_1943156289737653 (USD), Page "Firmkit", set on prod; app Live; paused live test passed 8 Dec (campaign, ad set, ad with the Page; deleted after) | Business Verification with the KvK extract and the card's verification, if not done (Jan); 2-tier + credit line later |
| Snapchat | org with a card, OAuth app and consent, adapter; an ad account per company; paused live test passed 8 Dec, twice (campaign and ad squad) | Public Profile allowlist (Ads Manager chat) |
| Microsoft | account 189418403 (on hold), developer token, Entra app, adapter; API user karsens@outlook.com (Super Admin); paused live test passed 8 Dec, twice (campaign, ad group, ad) | advertiser identity verification (Jan); Aggregator role later |
| TikTok | Business Center | ⏳ developer review (waiting); then the Marketing API app and adapter (Claude) |

- [ ] **By 13 Dec**: payment methods in the BV's name with its VAT number on Google, Meta and Snapchat (Jan; Microsoft done, postpay; Meta and Snapchat have the BV's card, only the VAT number NL870221140B01 left to enter). In the BV's live Stripe: turn on iDEAL and bank transfers (Settings → Payment methods; test mode works), and Radar's early fraud warnings reach the webhook (subscribed).
- [ ] ⏳ **By 20 Dec**: approve [ads-terms-draft.md](research/ads-terms-draft.md) and the 30-day notice (Jan); Jan's "Before the first real euro" list in [ads-legal.md](research/ads-legal.md) (KvK activity, W–BV agreement, Stripe Tax on the BV, Snap's written OK to resell); `ADS_LIVE` on for Firmkit, one ~$50 real campaign per network end to end.
- [ ] **By 31 Dec**: `ADS` open to every paid company, low caps for new companies; TikTok as soon as access comes.

## Capabilities to 100%

Built and shown to work for founders in production. Next steps per capability; all steps, sizes and the evidence: [capabilities-100.md](research/capabilities-100.md).

- [ ] **All**: a weekly prod smoke run on Firmkit, one happy path per capability (Claude); after 22 Dec, read the failed calls in /admin/metrics again (Claude).
- [ ] **1 Website + apps**: Sign in with Google for apps ([#230](https://github.com/janwilmake/openpolsia/pull/230)): Jan checks both callback URIs are on the OAuth client (consent screen in production since 7 Dec), then Claude signs in on a Firmkit app. Then split `src/capabilities/hosting/apps.ts` (5,000+ lines) (Claude). `deployApp`/`listApps` say `database: false` for a D1-only app: count D1 too (Claude, S).
- [ ] **3 Payments**: a live-money approval end to end, none so far (Claude); the agency flow in live mode with a second Google account (Claude). Early January: the first real monthly fee check for December (cron, /admin/metrics) and a test dispute lost after its month ended ([fee-refund-test.md](research/fee-refund-test.md)) (Claude). Then VAT for founders' sales (Stripe Tax, OSS report) (Claude). Later: a sweep for lost disputes whose webhook never came.
  - [ ] The monthly check and a webhook can both return the fee on a partial refund when they run at the same moment (never more than the whole fee): read the fee again just before posting (Claude).
- [ ] ⏳ **4 Wallet, card, billing**: pricing v3 and the combined notice (Jan, below); past due (6 of 14: trials whose first charge failed, founders who never came back): in Stripe, Revenue recovery → after the last retry cancel the subscription (Jan); the billing lifecycle is built behind `PRICING_V3_BILLING_FROM` (grace, statements, limit notices); open: someone in the team pays for a company: built, off (`TEAM_PAYER`; run migration 0122, deploy, set it to `true`); an outbound-only phone pause (Claude).
- [ ] **5 Own domain**: domain sales live ([#216](https://github.com/janwilmake/openpolsia/pull/216), [#223](https://github.com/janwilmake/openpolsia/pull/223); sandbox off since 8 Dec): buy one cheap real domain, check www + bare domain go live, the registrant email, the expiry; keep the "Firmkit AI" account free of our own zones (the registrar token edits all of them); optional: ask Cloudflare's registrar team whether reselling is covered (Jan). Move without downtime: on Cloudflare DNS (where Cloudflare can't pre-validate) the switch is seen while the domain page is open (every 4 s) or by the 15-minute cron, so a founder who changes the record with the page closed can get minutes of 522: a 1-minute check for moving addresses (Claude). Two test subdomains stuck at SSL since 6 Dec (Claude). A bought domain still gets the 48 h "one step left" email with DNS steps and the 7-day release of a domain that never went live: make both ours (an owner alert, never released) (Claude).
- [ ] **6 Email**: platform emails don't name a domain bought here in its first 26 h (Spamhaus ZRD sent the first weekly update to Spam); a founder's own domain registered the same day can still hit it (Claude, later); Resend: set `RESEND_DOMAIN_LIMIT` to the plan's number, upgrade to Scale before announcing several domains per company ([#213](https://github.com/janwilmake/openpolsia/pull/213)) (Jan); Then newsletter sequences ([business-types.md](research/business-types.md)) (Claude).
- [ ] **7 Ads**: the Ads section above.
- [ ] **8 Social**: see the Social section at the top.
- [ ] **9 Meetings**: `add-meetings` in a real browser with a host and the waiting room (Claude); an eval scenario for add-meetings (Claude).
- [ ] **10 Analytics**: one week of the Firmkit site's numbers against an independent count (Claude).
- [ ] **11 Recipes / skills**: skill evals after each recipe change: `node scripts/evals/run.mjs <scenario>` (Claude Code as the founder's Claude on an eval company; `--all` for every skill-*.json, the older ones not run yet) (Claude); eval scenarios for add-meetings, answer-email and run-ads (Claude).
- [ ] **12 Phone**: platform verified live on Firmkit 8 Dec up to the purchase (on, search, cap, paperwork requirements, close, on again; [#314](https://github.com/janwilmake/openpolsia/pull/314), [#315](https://github.com/janwilmake/openpolsia/pull/315)). Jan: top up the wallet ($10 minimum), say yes to one US local number ($1.27 a month: Twilio's $1.15 + 10%, no refund), add-phone's app, a test call and a text (cents), then release it.
- [ ] **13 Team**: invite, email, link and revoke verified live 8 Dec; the invite page in the wrong account has a "Sign in as" button. Jan: invite a second Google account of his (e.g. wijnand@karsens.com), join from a browser signed in as it, check its agent sees Firmkit, remove it. Non-Google addresses join by a sign-in link the invite page emails (verified live 8 Dec, [#352](https://github.com/janwilmake/openpolsia/pull/352)).
- [ ] **14 Routines**: daily ideas is the one routine ([src/platform/ideas](src/platform/ideas/)): after the release, point ideas@ on both domains at the Worker (Claude), then turn it on for real once in Claude, Claude Code, ChatGPT and Cursor (does the run reach us, does the email come, does the button fill in the message) and correct `skills/setup-routines/clients.md` (Jan's accounts, with Claude). Event triggers: one real routine with an API trigger and `testRoutineTrigger` (Jan).
- [ ] **15 Account**: Export data and Delete account signed in with a spare Google account (the download and the Delete click were checked live only up to the sign-in; the deletion itself ran live through the cron) (Claude); `phone_compliance` and ads rows deleted with a company ([promises-check.md](research/promises-check.md)) (Claude).
- [ ] ⏳ **16 Trust**: legal text: the terms and privacy page of 2027-02-01 (in force 1 Feb) have Twilio, sessions, the notice log, self-serve export and deletion; still open from [promises-check.md](research/promises-check.md): short-lived cookies, the mail limits' wording (Jan OKs, then a next version); publish `2027-02-01` again in place for the breach line, then a new dry run, before the notice goes out (Claude); an outside check of `/status.json`, since /status runs in the worker it reports on (Claude); /dpa and /security to the BV with the move (Claude). For MKB (10+ people): /dpa signable as the BV with its sub-processors, where the data lives (EU), a /security page an IT person can check, export at any time (Claude).

## Jan

- [ ] ⏳ **Files from a Claude chat** (`saveFile`, `src/mcp/mcp-file-transfer.ts`, off): the Claude directory listing first; then its Settings → File hosts (the listing's host) and file transfers for a test account (mcp-review@anthropic.com) (Jan); then `MCP_FILES` = that account's user id, a real test, and "on" (Claude).
- [ ] ⏳ **"Jan builds your first version"** (`src/platform/start-build.ts`, off; [#486](https://github.com/janwilmake/openpolsia/pull/486)): merge it; nothing shows before `BV_FROM` has passed (the pages name Jan from then on); make the account jan@firmkit.ai once firmkit.ai gets mail (name, photo, sign in once) and turn model training off in the Claude you build with; then `JAN_BUILDS_PER_DAY` = `3` (`0` before Jan's own days off). The five translations: read by someone who speaks them (nobody has).
- [ ] **firmkit.ai** ([#417](https://github.com/janwilmake/openpolsia/pull/417)): Search Console (Domain property firmkit.ai, then Change of address from firmkit.cc); the networks' callbacks `https://firmkit.ai/connect/<network>/callback` at LinkedIn, X, Meta (Facebook, Instagram, Threads), Google (YouTube), Reddit and Pinterest; then Claude adds firmkit.ai to `SOCIAL_SITES`. Stores stay on firmkit.cc/mcp.
- [ ] **Search: openpolsia.com is the original** (`SEO_HOME` in `src/platform/site-seo.ts`): every host's canonical, sitemap and IndexNow name openpolsia.com. Submit `https://openpolsia.com/sitemap.xml` in Search Console and Bing Webmaster Tools (Jan). The later switch to firmkit.ai: `SEO_HOME` = `https://firmkit.ai`, then Change of address in Search Console (Claude, when Jan says so).
- [ ] ⏳ **Move W to the BV this weekend** ([move-to-bv.md](research/move-to-bv.md) §5, [#471](https://github.com/janwilmake/openpolsia/pull/471)): review of #471; Jan signs, pays and does Stripe by Sun 13 Dec, and decides on the open invoices of the overdue subscriptions (collection is paused until 15 Jan); KvK trade names and activity within a week of signing, by 20 Dec (Jan); Claude merges, sets `BV_FROM`, deploys and publishes both terms versions. 15 Jan: billing details at the providers (Jan); then founders' legal pages that name W as host (Claude), close W (Jan).
- [ ] ⏳ **Combined notice on Mon 14 Dec, at the latest the 15th** ([notice-mailer.md](research/notice-mailer.md)): the stored `terms-2027-02` has the old text: store the new one, publish `2027-02-01` again from the files, dry run (Claude); Jan says "send".
- [ ] **Pricing switch (v3)** ([pricing-v3.md](research/pricing-v3.md)). Live for everyone since 8 Dec (always on, no flag): free unlimited companies, the card gate (apps running then grandfathered), wallet renewals for domains without a card. Up to 500 apps a company. The rest on **1 Feb 2027, 00:00 UTC**, the date the notice and the terms of 2027-02-01 name. The flat 10% on sales starts on 12 Dec 2026, 11:00 UTC (`FEE_FLAT_FROM`; no month to the end of January costs more than the old brackets):
  - [ ] Before 31 Jan: the Stripe restricted live key gets Prices: Read and Invoices: Read; the v3-subscribers run reads both (on 8 Dec the plan-move dry run failed on Prices: Read) (Jan).
  - [ ] Deploy before 1 Feb with, in wrangler.json `env.prod.vars`, `PRICING_V3_BILLING_FROM` = `2027-02-01T00:00:00Z` (Claude): usage at cost + 10% from February, the shared $2 allowance for every account, grace/pauses/statements, renewals from the wallet for every domain. /terms and /privacy switch to version 2027-02-01 by themselves at that minute; domains bought before 8 Dec renew at + 10% from then (code).
  - [ ] 12 Dec, 11:00 UTC: Stripe Connect → Platform pricing: 10%, min €0.30 (live and test) (Jan). Until it is set Stripe takes 20%; the monthly check returns what is above the fee.
  - [ ] 1 Feb: `scripts/opadmin.sh post /admin/api/billing/v3-subscribers '{}'` (dry run); its credits should match what the notice promised (paid variants: 2 × their monthly fee); then `{"apply":true}` (cancels each subscription at period end, credits 2 months' fee) (Claude, Jan checks).
  - [ ] 1 Feb: `GET /admin/api/terms` says `inForce` 2027-02-01; firmkit.ai/terms and openpolsia.com/terms show the new text (Claude).
  - [ ] The static texts PR (README, POSITIONING, store texts, skills: [pricing-v3-static-texts.md](research/pricing-v3-static-texts.md)) merged with the switch's deploy.
  - [ ] Later, as before: Stripe Tax on our own sales (NL + EU OSS, `txcd_10103001`), then `STRIPE_TAX` = `1`; from 1 Feb the terms are a fixed version, so VAT in them needs a new terms version (with notice if it changes what people pay).
  - Auto-charge setup: the Stripe restricted live key needs PaymentIntents: Write and PaymentMethods: Read (auto-recharge uses them already: verify). Agent-purchase receipts come from the brand's noreply sender (no setup).
  - Monthly top-up (8 Dec): the restricted live key also needs Subscriptions: Write, Products: Write, Invoices: Read and Checkout Sessions: Write; the webhook endpoint needs `customer.subscription.created/updated/deleted/paused/resumed`, `invoice.paid` and `invoice.payment_failed` (Jan checks in Stripe's dashboard).
- [ ] ⏳ **Drop-off** ([drop-off.md](research/drop-off.md)): a personal email to the 6 paying and 6 past-due founders (none connected since the move), with /call; say yes to Claude rewriting the connect email and a welcome email for founders who already have a company.
- [ ] ⏳ **Google Business Profile** ([#610](https://github.com/janwilmake/openpolsia/pull/610), built, waits for the social inbox core): Jan checks the API quota and sends the access request, then a separate OAuth client and `GBP_CLIENT_ID`/`_SECRET` ([docs/gbp-api-access.md](docs/gbp-api-access.md)).
- [ ] ⏳ **ChatGPT app**: OpenAI ID check (Organization settings → Verifications); a Google account for OpenAI's reviewers (send Claude the address).
- [ ] **Stores, your login needed** (Claude has the values): Gemini Connected Apps form, Perplexity connector form, Meta Muse, ClawHub publish script, Kimi, Rakazo, n8n template. Later: Copilot Studio, awesome-copilot.
- [ ] **Listings**: check the MCP Bundles page is published; tick "tested in Cline" ([cline#4515](https://github.com/cline/mcp-marketplace/issues/4515)); awesome-claude-code form opens 20 Dec ([distribution-plan.md](research/distribution-plan.md)).

## Claude

- [ ] ⏳ Ads: the effective fee ($10 vs $25 per $100) on /alternatives/polsia, once Jan OKs the public text ([ads-competitors.md](research/ads-competitors.md)). (Claude, S)
- [ ] Ads: video ads (Meta, Snapchat) once merged: a paused live test of a Meta video ad through `/admin/api/ads/campaign` (draft, approve, tick, network-state, stop, close, purge); Snapchat's once our Public Profile is allowed. (Claude, S)
- [ ] Ads: Google Performance Max `validate` passed on 10 Dec. Meta Advantage+ with 3 ads in a paused live test once Firmkit's owner has done `adBalance verify` and the ad balance covers a $10 cap ([ads-build.md](research/ads-build.md#the-networks-ai-and-variations-9-dec)). (Claude, S)
- [ ] Worker moves with Durable Objects: two real workers moved end to end on 8 Dec (kit, token, secrets by the handoff, import, freeze, switch). Next move: run the final `onlyChanged` delta with the own domain as `exportUrl` after `setupDomain`.
- [ ] D1 on Firmkit vs real D1 (9 Dec, the same 35 calls): results, `rows_read`/`rows_written` and error texts equal; a 14 MB import 13 s, `onlyChanged` 4.5 s. Left: `_openpolsia_served` and `_openpolsia_import` show in a D1 database's `sqlite_master` (D1 shows only `_cf_KV`): keep those marks in storage KV for D1 stores (a runtime, after #412). `withSession("bogus")` runs (D1: `D1_ERROR: invalid commitToken bookmark provided: bogus`). (Claude, S)
- [ ] R2 on Firmkit drops `customMetadata`, and refuses keys with characters a file name can't have (one of uithub-cache's 49,689 objects didn't move). Next import speedup if needed: a runner fetches its next page while it stores the current one (16 runners after this deploy; 8 copied 110 objects/s). (Claude, M)
- [ ] Secret levels ([#364](https://github.com/janwilmake/openpolsia/pull/364)), after the deploy: one app secret, one account secret in a company you own alone, and `manageSecret move` between levels; then a handover in a test company: the old owner's account secrets stop reaching it (Jan).
- [ ] ⏳ Storage per MB-day ([#377](https://github.com/janwilmake/openpolsia/pull/377)): the company's own database is only shown until `STORAGE_BILLING_FROM` is set (after the pricing notice: Jan). Repos on Cloudflare Artifacts aren't metered (no size in its API); meter them once Artifacts reports a size. Companies without apps don't mirror usage, so their own database isn't noted until they have one. (Claude, S)
- [ ] Moving Workers in: `OP_SURVEY_DIR=<folder of repos> node scripts/check.mjs app-build-survey` deploys each as it is. Of about 260 Worker repos, 204 deploy; build gaps left: npm modules over 1.5 MB (twilio, workers-og: an `app_file` row's limit), `nodejs_compat` (Node built-ins), `.wasm` imports, decorators on class members. The rest isn't the build: files the repo doesn't have, other workers' Durable Objects, over 100 files.
- [ ] Start flow, after the deploy: connect once for real from `/start` with Claude (web and phone), ChatGPT (a Business workspace), Claude Code and Cursor; check that the first message opens filled in at claude.ai. A week later read "Landing page to connected" in `/admin/metrics`.
- [ ] Drop-off follow-ups ([drop-off.md](research/drop-off.md)): run the funnel again on 22 Dec.
- [ ] ⏳ ChatGPT demo video (5 test cases), after the reviewer login.
- [ ] Connected, then no call (founder watch, 9 Dec): a ChatGPT founder (16 h) and a Perplexity + Claude founder with an older company (8 h, no welcome: the welcome skips founders with a company). Check that ChatGPT and Perplexity call tools after the OAuth (does ChatGPT need `@OpenPolsia` or the connector picked in the chat?), and say how in the connect page and the welcome email per client. (Claude, S)
- [ ] Monthly, first Monday: installs per store (`?ref=`), mcptop rank.
- [ ] ⏳ Weekly, until Jan picks a relay or API: `node scripts/ofac-push.mjs` (needs `scripts/opadmin.sh login`).
- [ ] AI in apps ([ai-vs-openrouter.md](research/ai-vs-openrouter.md)), after the speed work:
  - [ ] Zero retention on the gateway apps use: ask Cloudflare how, have it confirmed in writing, then say so on /privacy.
  - [ ] A weekly check that every model we list still answers; a failure mails the owner.
  - [ ] A second model an app can name, used when the first is down or busy.

## Waiting for others

- [ ] ⏳ TikTok ads developer review.
- [ ] ⏳ Google Ads Basic access; Google Business Profile API access.
- [ ] ⏳ Store reviews: Claude directory (connector and plugin), Grok, Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b.
- [ ] ⏳ PRs and issues: Docker MCP Catalog, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye, agentic-awesome-skills, Warp, about 15 awesome lists.
- [ ] ⏳ Once the repo is older or has stars: VoltAgent and heilcheng skills lists, awesome-opencode, SkillsMP.

## Later

Founders get stuck at traffic, getting paid and delivering; we get them past it with about 15 minutes a day. North star: weekly active founders (WAF, `/admin/metrics`).
Goals: 10 WAF two weeks running by 31 Dec 2026; 10 paying companies and a first outside founder with live sales in January; Q1 2027: 50 WAF, 30 paying, about $1k MRR, 30% week-4 retention.

- Jan, when there's time: **YouTube** ([#191](https://github.com/janwilmake/openpolsia/pull/191), keys set): Google verification of the sensitive scopes and the YouTube API Services audit (uploads stay private until then).
- Jan, when there's time: **Reddit** and **Pinterest** posting ([#191](https://github.com/janwilmake/openpolsia/pull/191)): request API access, create the apps, set the secrets named in the PR.
- Jan, when there's time: **AI recommendation tracker**: repo secrets `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`; Settings → Actions → "Allow GitHub Actions to create and approve pull requests". The scheduled run fails until then.
- Jan, when there's time: **Newsletter**: optional Turnstile widget (`TURNSTILE_SITE_KEY`, secret `TURNSTILE_SECRET_KEY`); check 20,000 emails a day fits the Resend plan.
- Jan, when there's time: **Frontier models in apps**: optional daily spend cap on the gateway; top up the AI Gateway credits before they run out.
- [ ] Jan: give the platform's gateway token **AI Gateway Read** (Cloudflare account 411e…). Without it our AI cost can't be compared with the gateway's (`ai_gateway_cost` says skipped), and a Claude answer a visitor leaves halfway is charged without its hidden thinking.
- Jan, when there's time: **Agent trial**: decide worker apps for trials and a fourth tier ([agent-first-trial.md](research/agent-first-trial.md)). File the Public Suffix List entry ([psl-submission.md](research/psl-submission.md)).
- Jan, when there's time: **Phone assistants** ([phone-assistants.md](research/phone-assistants.md)): a Poke Kitchen recipe; ask Pally to recognise Firmkit by name.
- Jan, when there's time: **Stripe**: ask for Stripe Provisioning (hosting) and a Stripe Directory profile.
- Ads at scale: a client account per company, credit lines, Meta 2-tier, Microsoft Aggregator, Paved ([ads.md](research/ads.md)).
- **First after the autopilot (~26 Dec): the founder's own Stripe for app checkouts and subscriptions too** (Jan, 14 Dec). Today the owner-level Stripe (stripe-owner.ts, SHARED_STRIPE, on for Wilmake only) does only one-off EUR payment links up to SHARED_LIMIT_CENTS, so apps with checkout or subscriptions (uithub, screenless, roost) need a verified account per company. Build: solo companies' apps (`"stripe"` in openpolsia.json) create checkouts, subscriptions, the billing portal and get webhooks through the platform on the owner's account, scoped by our own records and metadata, so an app never holds a key that lists the whole account; the way out to a company's own account stays as today. Money feature: independent review.
- **Traffic rules per company**: `"block"` in `openpolsia.json` (header, user agent, country, path prefix, IP/CIDR; a 403 in app-edge before app code, metered as one request; counts per rule in `appLogs`) is in [#588](https://github.com/janwilmake/openpolsia/pull/588) (review, then openapisearch's rules, then replace rarecontext's admin rule) (Claude). Next: compile every company's `block` into host-scoped clauses in our zone's free WAF custom rules (Free: 5 rules, ~4 KB each; one is rarecontext's), synced on deploy and promote, the edge 403 as fallback (a WAF rule on `http.user_agent eq "Go-http-client/2.0"` stopped curl but not the real bot on Jan's zone: why?); Enterprise later: `cf.hostname.metadata` per custom hostname. Then a challenge (Turnstile) per path, a rate limit per path, a default list of bad bots, AI crawlers allowed or not; `getAnalytics`: top user agents and countries per app. Seen in Dec: ByteDance agents 1.75M requests a day on openapi-mcp-server, a residential-proxy scraper on rarecontext (~$8.50 in 3 days).
- App platform, in order: D1 read replicas ([d1-replicas.md](research/d1-replicas.md)), Vectorize, Workflows, page content and scraping, apps calling each other (service bindings in [queues.md](research/queues.md), also a queue shared by two apps; the customer list imports sign-ups and the sales pipeline files bookings with `changeAppData script` until then), Cache, Turnstile per app (the survey, waitlist and support recipes use a hidden field and limits until then), contact-form messages as customer email in the company inbox (so `draftReply` and the email routine work for them), Analytics Engine, Email Routing per app, TCP and Hyperdrive, Containers, EU data residency (an app asking for it is refused until then; design: [eu-storage.md](research/eu-storage.md)), document processing.
- Mail events to apps: an app learns of the replies the company gets (a mail event to the app); the sales pipeline (grow `pipeline.md`) has the agent file them with `changeAppData script` until then.
- Developer workflow: Git as source of truth, a preview per branch, checks in `openpolsia.json`, PRs as cards, merge = live, issues, GitHub sync.
- Multiplayer 4+: team chat, guests, agent identities, email per person and shared inboxes, calendars, team meetings, push and a phone app, shared channels with customers, privacy kit, Slack app, Google/Microsoft calendar sign-in, IMAP, SSO; a price per seat ([multiplayer-and-team.md](research/multiplayer-and-team.md)).
- Business-type gaps: templates (tickets, classes, stays, donations, courses), email sequences and list import, rank tracking and Search Console, in-person payments, marketplace payouts, SMS and WhatsApp reminders ([business-types.md](research/business-types.md)).
- An AI receptionist on the phone ([phone.md](research/phone.md)); first, count how many companies are service businesses.
- Company credits and Stripe Issuing ([company-credits.md](research/company-credits.md)); hire a human ([hiring-humans.md](research/hiring-humans.md)); print-on-demand; products made after a payment.
- Agent trial: Link agent identity, a "Try without an account" OAuth button, worker apps ([agent-first-trial.md](research/agent-first-trial.md)).
- Read aloud (`AI_TTS`) once we decide how to mark synthetic audio (EU AI Act Art. 50); image generation after moderation and marking.
- Needs an account elsewhere (lower priority): WhatsApp, accounting and shipping tools, Product Hunt, G2, Trustpilot.
- Rename to Firmkit on firmkit.ai: when the stores are ready, or 15 Jan 2027 ([rename-firmkit.md](research/rename-firmkit.md)).
- Distribution after more tools: demo companies, short videos, Show HN, Product Hunt ([distribution-plan.md](research/distribution-plan.md)).
- With budget: Promptwatch or Otterly.AI, MCP Market listing ($69), newsletter sponsorships.
