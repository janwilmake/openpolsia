# TODO

What's left, by owner. Done items are deleted (git history and `research/` hold the details). Last updated 8 Dec 2026.

## Ads (top priority): live on Google, Microsoft, Snapchat, Meta, TikTok by 31 Dec

The founder's AI runs ads on our ad accounts, paid from the wallet (network spend + 10%), each campaign approved on a card, with caps and a kill switch. The BV runs ads: ad accounts, payment methods and invoices in its name. Research: [ads.md](research/ads.md), build: [ads-build.md](research/ads-build.md). Legal, VAT and network rules: [ads-legal.md](research/ads-legal.md); draft terms: [ads-terms-draft.md](research/ads-terms-draft.md). The ad money goes through the BV's own Stripe account (submitted for activation 8 Dec; test keys on prod) as a per-company ad balance, not the usage wallet.

Google, Meta and TikTok need a separate ad account per advertiser. So the shared accounts (Google client 615-454-2647, Meta act_377489783302502, and Microsoft 189418403 until the Aggregator role) carry only Firmkit's own ads (`ADS_SHARED_ACCOUNT_COMPANY`). Snapchat already gets an ad account per company.

| Network | Have | Open |
|---|---|---|
| Google | MCC 634-655-5786, client 615-454-2647 with billing, adapter; paused live test passed 8 Dec (again after #307) | Basic access (in review); client account per company after that |
| Meta | the BV's portfolio "Wilmake B.V.", app "Firmkit Ads BV", system user token, ad account act_1943156289737653 (USD), Page "Firmkit", set on prod; app Live; paused live test passed 8 Dec (campaign, ad set, ad with the Page; deleted after) | Business Verification with the KvK extract and the card's verification, if not done (Jan); 2-tier + credit line later |
| Snapchat | org with a card, OAuth app and consent, adapter; an ad account per company; paused live test passed 8 Dec, twice (campaign and ad squad) | Public Profile allowlist (Ads Manager chat) |
| Microsoft | account 189418403 (on hold), developer token, Entra app, adapter; API user karsens@outlook.com (Super Admin); paused live test passed 8 Dec, twice (campaign, ad group, ad) | advertiser identity verification (Jan); Aggregator role later |
| TikTok | Business Center | developer review (waiting); then the Marketing API app and adapter (Claude) |

- [ ] **By 13 Dec**: payment methods in the BV's name with its VAT number on Google, Meta and Snapchat (Jan; Microsoft done, postpay); the BV's VAT number (Jan). In the BV's live Stripe: turn on iDEAL and bank transfers (Settings → Payment methods; test mode works), and Radar's early fraud warnings reach the webhook (subscribed).
- [ ] **By 20 Dec**: approve [ads-terms-draft.md](research/ads-terms-draft.md) and the 30-day notice (Jan); Jan's "Before the first real euro" list in [ads-legal.md](research/ads-legal.md) (KvK activity, W–BV agreement, Stripe Tax on the BV, Snap's written OK to resell); `ADS_LIVE` on for Firmkit, one ~$50 real campaign per network end to end.
- [ ] **By 31 Dec**: `ADS` open to every paid company, low caps for new companies; TikTok as soon as access comes.

## Capabilities to 100%

Built and shown to work for founders in production. Next steps per capability; all steps, sizes and the evidence: [capabilities-100.md](research/capabilities-100.md).

- [ ] **All**: about 15 Dec, read the failed calls with their error text in /admin/metrics and make the top ones say the fix (Claude); a weekly prod smoke run on Firmkit, one happy path per capability (Claude).
- [ ] **1 Website + apps**: rollback, DB restore and a cron in prod on Firmkit (Claude); Sign in with Google for apps ([#230](https://github.com/janwilmake/openpolsia/pull/230)): Jan checks both callback URIs are on the OAuth client (consent screen in production since 7 Dec), then Claude signs in on a Firmkit app. Then split `src/capabilities/hosting/apps.ts` (5,000+ lines) (Claude).
- [ ] **2 Files, docs, repos**: the repo flow in prod on Firmkit: create, commit, clone on a laptop, restore (Claude).
- [ ] **3 Payments**: a live-money approval end to end, none so far (Claude); the agency flow in live mode with a second Google account (Claude). Early January: the first real monthly fee check for December (cron, /admin/metrics) and a test dispute lost after its month ended ([fee-refund-test.md](research/fee-refund-test.md)) (Claude). Then VAT for founders' sales (Stripe Tax, OSS report) (Claude). Later: a sweep for lost disputes whose webhook never came.
- [ ] **4 Wallet, card, billing**: pricing v3 and the combined notice (Jan, below); past due (6 of 14: trials whose first charge failed, founders who never came back): in Stripe, Revenue recovery → after the last retry cancel the subscription (Jan); the billing lifecycle is built behind `PRICING_V3_FROM` (grace, statements, limit notices); open: "I pay for this one" per company, an outbound-only phone pause (Claude). Day-1 trial emails ([#212](https://github.com/janwilmake/openpolsia/pull/212)) are obsolete under v3 (no trial).
- [ ] **5 Own domain**: domain sales live ([#216](https://github.com/janwilmake/openpolsia/pull/216), [#223](https://github.com/janwilmake/openpolsia/pull/223); sandbox off since 8 Dec): buy one cheap real domain, check www + bare domain go live, the registrant email, the expiry; keep the "Firmkit AI" account free of our own zones (the registrar token edits all of them); optional: ask Cloudflare's registrar team whether reselling is covered (Jan). Move without downtime: on Cloudflare DNS (where Cloudflare can't pre-validate) the switch is seen while the domain page is open (every 4 s) or by the 15-minute cron, so a founder who changes the record with the page closed can get minutes of 522: a 1-minute check for moving addresses (Claude). Two test subdomains stuck at SSL since 6 Dec; `checkDomain` refuses the company's own brand name ("firmkit") as a well-known brand (Claude). A bought domain still gets the 48 h "one step left" email with DNS steps and the 7-day release of a domain that never went live: make both ours (an owner alert, never released) (Claude). Domains via MCP (the `domains` tool: list, DNS, auto-renew, transfer out; the `move` tool moves a domain, an app or a repo between a founder's companies) and moved-in domains (import, DNS copy): move Jan's own domains per [domain-move-runbook.md](research/domain-move-runbook.md) (Jan).
- [ ] **6 Email**: platform emails don't name a domain bought here in its first 26 h (Spamhaus ZRD sent the first weekly update to Spam); a founder's own domain registered the same day can still hit it (Claude, later); Resend: set `RESEND_DOMAIN_LIMIT` to the plan's number, upgrade to Scale before announcing several domains per company ([#213](https://github.com/janwilmake/openpolsia/pull/213)) (Jan); weekly review: 0 of 594 companies ever sent an update, so Firmkit's own weekly routine sends one real update (Jan, with the routines test). Then newsletter sequences ([business-types.md](research/business-types.md)) (Claude).
- [ ] **7 Ads**: the Ads section above.
- [ ] **8 Social posts**: X images ([#217](https://github.com/janwilmake/openpolsia/pull/217)): check the X app is "Read and write" (for `media.write`), one test post with an image on X, LinkedIn and Bluesky (Jan); LinkedIn company pages ([#186](https://github.com/janwilmake/openpolsia/pull/186)): a second LinkedIn app, request the Community Management API, once granted secrets `LINKEDIN_PAGES_CLIENT_ID`/`_SECRET` and `LINKEDIN_PAGES` = `1` (Jan); one approved post per live network from Firmkit (Claude). Waiting: TikTok's posting review (then switch `TIKTOK_CLIENT_KEY`/`_SECRET` to production; confirm scheduled Direct Posts fit the audited UX), Meta app review (after the block) with the insights and delete scopes from [#192](https://github.com/janwilmake/openpolsia/pull/192), LinkedIn Community Management API.
- [ ] **9 Meetings**: `add-meetings` in a real browser with a host and the waiting room (Claude); an eval scenario for add-meetings (Claude).
- [ ] **10 Analytics**: one week of the Firmkit site's numbers against an independent count (Claude).
- [ ] **11 Recipes / skills**: skill evals after each recipe change: `node scripts/evals/run.mjs <scenario>` (Claude Code as the founder's Claude on an eval company; `--all` for every skill-*.json, the older ones not run yet) (Claude); eval scenarios for add-meetings, answer-email and run-ads (Claude).
- [ ] **12 Phone**: platform verified live on Firmkit 8 Dec up to the purchase (on, search, cap, paperwork requirements, close, on again; [#314](https://github.com/janwilmake/openpolsia/pull/314), [#315](https://github.com/janwilmake/openpolsia/pull/315)). Jan: top up the wallet ($10 minimum), say yes to one US local number ($1.27 a month: Twilio's $1.15 + 10%, no refund), add-phone's app, a test call and a text (cents), then release it.
- [ ] **13 Team**: invite, email, link and revoke verified live 8 Dec; the invite page in the wrong account has a "Sign in as" button. Jan: invite a second Google account of his (e.g. wijnand@karsens.com), join from a browser signed in as it, check its agent sees Firmkit, remove it. Non-Google addresses join by a sign-in link the invite page emails (verified live 8 Dec, [#352](https://github.com/janwilmake/openpolsia/pull/352)). Open: such a member signs in again only through an invite; the dashboard, /mcp's OAuth consent and /transfer/ are Google only (an email-link sign-in there for accounts without Google) (Claude, on Jan's word).
- [ ] **14 Routines**: store, token link, test fire to Anthropic's endpoint (401 on a dummy token, as expected) and delete verified live 8 Dec; runs now pass `company`, never `switchCompany` ([#314](https://github.com/janwilmake/openpolsia/pull/314)). Jan: a routine at claude.ai/code/routines with the OpenPolsia connector and an API trigger; give Claude its fire URL, paste the token on the `setRoutineTrigger` link, `testRoutineTrigger`; the run should show Firmkit's tools. Then Firmkit's weekly review routine (see 6 Email).
- [ ] **15 Account**: Export data and Delete account signed in with a spare Google account (the download and the Delete click were checked live only up to the sign-in; the deletion itself ran live through the cron) (Claude); `phone_compliance` and ads rows deleted with a company ([promises-check.md](research/promises-check.md)) (Claude).
- [ ] **16 Trust**: legal text: the terms and privacy page of 2027-02-01 (in force 1 Feb) have Twilio, sessions, the notice log, self-serve export and deletion; still open from [promises-check.md](research/promises-check.md): breach notice, short-lived cookies, the mail limits' wording (Jan OKs, then a next version); an outside check of `/status.json`, since /status runs in the worker it reports on (Claude); /dpa and /security to the BV with the move (Claude).

## Jan

- [ ] **Combined notice by 22 Dec** ([notice-mailer.md](research/notice-mailer.md)): text approved 8 Dec, stored as `terms-2027-02`, terms version `2027-02-01` published (readable at /terms/2027-02-01 and /privacy/2027-02-01), dry run done. Jan says "send"; Claude re-runs the dry run (trials that turned paid or past due since) and sends with its hash.
- [ ] **Move W to the BV** by 1 Feb 2027 ([move-to-bv.md](research/move-to-bv.md)): this week, say whether W has other activity, book a tax adviser, send Stripe the entity-change question (Claude drafts); voorovereenkomst signed before 31 Dec.
- [ ] **Pricing switch (v3)** ([pricing-v3.md](research/pricing-v3.md)). Live for everyone since 8 Dec (`PRICING_V3_FROM`): free unlimited companies, the card gate (apps running then grandfathered), wallet renewals for domains without a card. Up to 500 apps a company. The rest on **1 Feb 2027, 00:00 UTC**, the date the notice and the terms of 2027-02-01 name (they say that minute for the flat fee and March 2027 as the last bracket month, which the code counts from `FEE_FLAT_FROM`):
  - [ ] Before 31 Jan: the Stripe restricted live key gets Prices: Read and Invoices: Read; the v3-subscribers run reads both (on 8 Dec the plan-move dry run failed on Prices: Read) (Jan).
  - [ ] Deploy before 1 Feb with, in wrangler.json `env.prod.vars`, `PRICING_V3_BILLING_FROM` = `2027-02-01T00:00:00Z` and `FEE_FLAT_FROM` = `2027-02-01T00:00:00Z` (Claude): usage at cost + 10% from February, the shared $2 allowance for every account, grace/pauses/statements, renewals from the wallet for every domain. /terms and /privacy switch to version 2027-02-01 by themselves at that minute; domains bought before 8 Dec renew at + 10% from then (code).
  - [ ] As close to 00:00 UTC on 1 Feb as you can: Stripe Connect → Platform pricing: 10%, min €0.30 (live and test) (Jan). The monthly checks of January and February return what Stripe took above the fee then due.
  - [ ] 1 Feb: `scripts/opadmin.sh post /admin/api/billing/v3-subscribers '{}'` (dry run); its credits should match what the notice promised (paid variants: 2 × their monthly fee); then `{"apply":true}` (cancels each subscription at period end, credits 2 months' fee) (Claude, Jan checks).
  - [ ] 1 Feb: `GET /admin/api/terms` says `inForce` 2027-02-01 and `live.matchesInForce` true; firmkit.cc/terms and openpolsia.com/terms show the new text (Claude).
  - [ ] The static texts PR (README, POSITIONING, store texts, skills: [pricing-v3-static-texts.md](research/pricing-v3-static-texts.md)) merged with the switch's deploy.
  - [ ] Later, as before: Stripe Tax on our own sales (NL + EU OSS, `txcd_10103001`), then `STRIPE_TAX` = `1`; from 1 Feb the terms are a fixed version, so VAT in them needs a new terms version (with notice if it changes what people pay).
  - Auto-charge setup: the Stripe restricted live key needs PaymentIntents: Write and PaymentMethods: Read (auto-recharge uses them already: verify). Agent-purchase receipts come from the brand's noreply sender (no setup).
  - Monthly top-up (8 Dec): the restricted live key also needs Subscriptions: Write, Products: Write, Invoices: Read and Checkout Sessions: Write; the webhook endpoint needs `customer.subscription.created/updated/deleted/paused/resumed`, `invoice.paid` and `invoice.payment_failed` (Jan checks in Stripe's dashboard).
- [ ] **Drop-off** ([drop-off.md](research/drop-off.md)): a personal email to the 6 paying and 6 past-due founders (none connected since the move), with /call; say yes to Claude rewriting the connect email and a welcome email for founders who already have a company.
- [ ] **Google Business Profile API**: make sure the access request is sent; Claude builds it once granted.
- [ ] **ChatGPT app**: OpenAI ID check (Organization settings → Verifications); a Google account for OpenAI's reviewers (send Claude the address).
- [ ] **Stores, your login needed** (Claude has the values): Gemini Connected Apps form, Perplexity connector form, Meta Muse, ClawHub publish script, Kimi, Rakazo, n8n template. Later: Copilot Studio, awesome-copilot.
- [ ] **Listings**: check the MCP Bundles page is published; tick "tested in Cline" ([cline#4515](https://github.com/cline/mcp-marketplace/issues/4515)); awesome-claude-code form opens 20 Dec ([distribution-plan.md](research/distribution-plan.md)).

## Claude

- [ ] Worker moves, Durable Object data and secrets (the move kit, `importAppData` from `durable-object`, `uploadSecretLink` names): after the deploy, move one real worker with a Durable Object end to end (kit, token, import, `FIRMKIT_FREEZE`, `onlyChanged`, switch) and one worker's own secrets by the handoff; check that the runtime gives `ctx.id.name` for objects reached by id. The schema checks run in workerd in `check:do-import-workerd`. A company holds at most 20 secrets (`MAX_SECRETS`): many workers' secrets in one company need a higher limit or per-app secrets (Jan decides).
- [ ] `ctx.storage.kv` (the synchronous key-value API, there at the apps' compatibility date) isn't patched by the wrapper: its writes skip the write guard, the usage count and an imported object's written mark. Patch its `put` and `delete` too (`__replace` keeps originals by method name in `__orig`, which storage's `put` and `delete` already use). (Claude, S)
- [ ] After 13 Dec: drop `mail_domain_v1` and `social_account_v1` (Jan OK'd 8 Dec).
- [ ] Drop-off follow-ups ([drop-off.md](research/drop-off.md)): store failed MCP calls' error text; one name for the app argument (`app` vs `name`); run the funnel again on 22 Dec.
- [ ] ChatGPT demo video (5 test cases), after the reviewer login.
- [ ] Monthly, first Monday: installs per store (`?ref=`), mcptop rank.
- [ ] Weekly, until Jan picks a relay or API: `node scripts/ofac-push.mjs` (needs `scripts/opadmin.sh login`).
- [ ] Repos: after any `git push` (repoPushLink, importRepo), `commitFolder` refuses until `restoreFromRepo`. Restoring overwrites the documents with the pushed tree, so a founder who pushes from git and then edits documents is stuck.
  - Proposed fix 1: `commitFolder` accepts the push and records it when the documents equal the pushed head's tree, or that tree minus the files the push added.
  - Proposed fix 2, at least: name the safe way out in the refusal (restore only when the documents are older than the push).
  - Seen 8 Dec while moving 10 GitHub repos.

## Waiting for others

- [ ] TikTok ads developer review.
- [ ] Google Ads Basic access; Google Business Profile API access.
- [ ] Store reviews: Claude directory (connector and plugin), Grok, Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b.
- [ ] PRs and issues: Docker MCP Catalog, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye, agentic-awesome-skills, Warp, about 15 awesome lists.
- [ ] Once the repo is older or has stars: VoltAgent and heilcheng skills lists, awesome-opencode, SkillsMP.

## Later

Founders get stuck at traffic, getting paid and delivering; we get them past it with about 15 minutes a day. North star: weekly active founders (WAF, `/admin/metrics`).
Goals: 10 WAF two weeks running by 31 Dec 2026; 10 paying companies and a first outside founder with live sales in January; Q1 2027: 50 WAF, 30 paying, about $1k MRR, 30% week-4 retention.

- Jan, when there's time: **YouTube** ([#191](https://github.com/janwilmake/openpolsia/pull/191), keys set): Google verification of the sensitive scopes and the YouTube API Services audit (uploads stay private until then).
- Jan, when there's time: **Reddit** and **Pinterest** posting ([#191](https://github.com/janwilmake/openpolsia/pull/191)): request API access, create the apps, set the secrets named in the PR.
- Jan, when there's time: **AI recommendation tracker**: repo secrets `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`; Settings → Actions → "Allow GitHub Actions to create and approve pull requests". The scheduled run fails until then.
- Jan, when there's time: **Newsletter**: optional Turnstile widget (`TURNSTILE_SITE_KEY`, secret `TURNSTILE_SECRET_KEY`); check 20,000 emails a day fits the Resend plan.
- Jan, when there's time: **Frontier models in apps**: optional daily spend cap on the gateway; top up the AI Gateway credits before they run out.
- Jan, when there's time: **Agent trial**: decide worker apps for trials and a fourth tier ([agent-first-trial.md](research/agent-first-trial.md)). File the Public Suffix List entry ([psl-submission.md](research/psl-submission.md)).
- Jan, when there's time: **Phone assistants** ([phone-assistants.md](research/phone-assistants.md)): a Poke Kitchen recipe; ask Pally to recognise Firmkit by name.
- Jan, when there's time: **Stripe**: ask for Stripe Provisioning (hosting) and a Stripe Directory profile.
- Ads at scale: a client account per company, credit lines, Meta 2-tier, Microsoft Aggregator, Paved ([ads.md](research/ads.md)).
- App platform, in order: Vectorize, Queues ([queues.md](research/queues.md)) and Workflows, page content and scraping, apps calling each other (service bindings, also in queues.md; the customer list imports sign-ups with `runAppScript` until then), Cache, Turnstile per app (the survey, waitlist and support recipes use a hidden field and limits until then), contact-form messages as customer email in the company inbox (so `draftReply` and the email routine work for them), Analytics Engine, Email Routing per app, TCP and Hyperdrive, Containers, EU data residency, document processing.
- Developer workflow: Git as source of truth, a preview per branch, checks in `openpolsia.json`, PRs as cards, merge = live, issues, GitHub sync.
- Multiplayer 4+: team chat, guests, agent identities, email per person and shared inboxes, calendars, team meetings, push and a phone app, shared channels with customers, privacy kit, Slack app, Google/Microsoft calendar sign-in, IMAP, SSO; a price per seat ([multiplayer-and-team.md](research/multiplayer-and-team.md)).
- Business-type gaps: templates (tickets, classes, stays, donations, courses), email sequences and list import, rank tracking and Search Console, in-person payments, marketplace payouts, SMS and WhatsApp reminders ([business-types.md](research/business-types.md)).
- An AI receptionist on the phone ([phone.md](research/phone.md)); first, count how many companies are service businesses.
- Company credits and Stripe Issuing ([company-credits.md](research/company-credits.md)); hire a human ([hiring-humans.md](research/hiring-humans.md)); print-on-demand; products made after a payment.
- Agent trial: Link agent identity, a "Try without an account" OAuth button, worker apps ([agent-first-trial.md](research/agent-first-trial.md)).
- Read aloud (`AI_TTS`) once we decide how to mark synthetic audio (EU AI Act Art. 50); image generation after moderation and marking.
- Needs an account elsewhere (lower priority): WhatsApp, accounting and shipping tools, Product Hunt, G2, Trustpilot.
- Rename to Firmkit on firmkit.cc: when the stores are ready, or 15 Jan 2027 ([rename-firmkit.md](research/rename-firmkit.md)).
- Distribution after more tools: demo companies, short videos, Show HN, Product Hunt ([distribution-plan.md](research/distribution-plan.md)).
- With budget: Promptwatch or Otterly.AI, the firmkit.ai domain, MCP Market listing ($69), newsletter sponsorships.
