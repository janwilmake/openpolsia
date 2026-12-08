# TODO

What's left, by owner. Done items are deleted (git history and `research/` hold the details). Last updated 8 Dec 2026.

## Ads (top priority): live on Google, Microsoft, Snapchat, Meta, TikTok by 31 Dec

The founder's AI runs ads on our ad accounts, paid from the wallet (network spend + 10%), each campaign approved on a card, with caps and a kill switch. The BV runs ads: ad accounts, payment methods and invoices in its name. Research: [ads.md](research/ads.md), build: [ads-build.md](research/ads-build.md). Legal, VAT and network rules: [ads-legal.md](research/ads-legal.md); draft terms: [ads-terms-draft.md](research/ads-terms-draft.md). The ad money goes through the BV's own Stripe account (submitted for activation 8 Dec; test keys on prod) as a per-company ad balance, not the usage wallet.

Google, Meta and TikTok need a separate ad account per advertiser. So the shared accounts (Google client 615-454-2647, Meta act_377489783302502, and Microsoft 189418403 until the Aggregator role) carry only Firmkit's own ads (`ADS_SHARED_ACCOUNT_COMPANY`). Snapchat already gets an ad account per company.

| Network | Have | Open |
|---|---|---|
| Google | MCC 634-655-5786, client 615-454-2647, adapter | billing on 615-454-2647 (Jan); Basic access (in review); client account per company after that |
| Meta | system user, act_377489783302502, adapter | Business Verification of the BV, a Page (`META_ADS_PAGE_ID`), billing (Jan); 2-tier + credit line later |
| Snapchat | org, OAuth app and consent, adapter | payment method on the org (Jan); Public Profile allowlist (Ads Manager chat) |
| Microsoft | account 189418403, developer token, Entra app, adapter ([#270](https://github.com/janwilmake/openpolsia/pull/270)) | the ads login is a Google account, the API needs a Microsoft one: invite karsens' Outlook account as Super Admin (Settings → User management, form filled in) and accept the email (Jan), then Claude retests; advertiser identity verification (Jan); Aggregator role later |
| TikTok | Business Center | developer review (waiting); then the Marketing API app and adapter (Claude) |

- [ ] **By 13 Dec**: payment methods in the BV's name with its VAT number on Google, Meta and Snapchat (Jan; Microsoft done, postpay); Meta Business Verification and the Page (Jan); the BV's VAT number (Jan). In the BV's Stripe (test and live): turn on iDEAL and bank transfers (Settings → Payment methods), then `scripts/opadmin.sh post /admin/api/ads/campaign '{"action":"stripe-webhook-events"}'` (Claude) so the webhook hears bank transfers and fraud warnings.
- [ ] **By 20 Dec**: approve [ads-terms-draft.md](research/ads-terms-draft.md) and the 30-day notice (Jan); Jan's "Before the first real euro" list in [ads-legal.md](research/ads-legal.md) (KvK activity, W–BV agreement, Stripe Tax on the BV, Snap's written OK to resell); the landing snapshot, the DSA notice form and per-network reports (Claude, PR D part 2; tiers, funding rules, bans and automatic stops are built); `ADS_LIVE` on for Firmkit, one ~$50 real campaign per network end to end.
- [ ] **By 31 Dec**: `ADS` open to every paid company, low caps for new companies; TikTok as soon as access comes.

## Jan

- [ ] **Combined notice by 22 Dec** ([notice-mailer.md](research/notice-mailer.md), the draft at the end: pricing + ads terms + the move to the BV): approve the combined notice text, then Claude sends it (dry-run first). Before that: the bracketed dates, and where the new terms text can be read (`[new terms link]`, published as version `2027-02-01`).
- [ ] **Move W to the BV** by 1 Feb 2027 ([move-to-bv.md](research/move-to-bv.md)): this week, say whether W has other activity, book a tax adviser, send Stripe the entity-change question (Claude drafts); voorovereenkomst signed before 31 Dec.
- [ ] **Meta block**: your Facebook account can't link the Firmkit app to the business portfolio. Confirm your ID in Accounts Center, request review in Business Support Home → Account Quality, or add a second admin with an older account. Blocks Instagram/Facebook posting ([#181](https://github.com/janwilmake/openpolsia/pull/181)) and Meta app review.
- [ ] **Pricing switch** ([#221](https://github.com/janwilmake/openpolsia/pull/221), merged, inert until these steps; email: [pricing-change-email.md](research/pricing-change-email.md)), in order:
  - [ ] Stripe restricted live key: add **Prices: Read**.
  - [ ] Company plan product: new price USD 20/month, tax_behavior exclusive, tax code `txcd_10103001` (live and test); secret `STRIPE_PRICE_COMPANY` = its id; `PLAN_PRICE_CENTS` = `2000`.
  - [ ] Approve the email text and dates; Claude sends it (now part of the combined notice above).
  - [ ] On or after the email's day: Stripe Connect → Platform pricing: 10%, min €0.30 (live and test).
  - [ ] Deploy with `FEE_FLAT_FROM` = that minute (Claude also updates README, POSITIONING and store texts in `research/`).
  - [ ] Move date: `scripts/opadmin.sh post /admin/api/billing/plan-move '{}'` (dry run), then `"apply":true`.
  - [ ] Set `USAGE_MARKUP_FROM` = the email's [usage month], e.g. `2027-02-01T00:00:00Z` (deploy before that day: a month already started would be marked up whole; usage above the included amount at cost + 10% from then; texts switch by themselves).
  - [ ] Decide ([#275](https://github.com/janwilmake/openpolsia/pull/275)): the markup also on app email ($1.00 per 1,000 is already above Resend's $0.90)? Calls are exempt in proportion to the month's cost; OK?
  - [ ] Stripe Tax on our own sales (NL + EU OSS, `txcd_10103001`), then `STRIPE_TAX` = `1`. Not before the $20 exclusive price.
- [ ] **Domain sales** ([#216](https://github.com/janwilmake/openpolsia/pull/216), [#223](https://github.com/janwilmake/openpolsia/pull/223); sandbox purchase works): remove `DOMAIN_SALES_SANDBOX`, buy one cheap real domain, check www + bare domain go live, the registrant email, the expiry. Keep the "Firmkit AI" account free of our own zones (the registrar token edits all of them). Optional: ask Cloudflare's registrar team whether reselling is covered.
- [ ] **Resend**: set `RESEND_DOMAIN_LIMIT` to the plan's number; upgrade to Scale before announcing several domains per company ([#213](https://github.com/janwilmake/openpolsia/pull/213)).
- [x] Decided 8 Dec (Jan): refused sender names and forward rules as built (#213); outreach rules as built (#218); the Stripe-link email is enough proof of the client, said in the terms (#237). Delete this line once the PRs' texts say so.
- [ ] **Sign in with Google for apps** ([#230](https://github.com/janwilmake/openpolsia/pull/230)): check both callback URIs are listed on the OAuth client (the consent screen is in production since 7 Dec).
- [ ] **Day-1 trial emails**: OK the texts ([#212](https://github.com/janwilmake/openpolsia/pull/212)), then Claude builds them.
- [ ] **X images** ([#217](https://github.com/janwilmake/openpolsia/pull/217)): check the X app is "Read and write" (for `media.write`); one test post with an image on X, LinkedIn and Bluesky.
- [ ] **LinkedIn company pages** ([#186](https://github.com/janwilmake/openpolsia/pull/186)): a second LinkedIn app, request the Community Management API; once granted, secrets `LINKEDIN_PAGES_CLIENT_ID`/`_SECRET` and `LINKEDIN_PAGES` = `1`.
- [ ] **YouTube** ([#191](https://github.com/janwilmake/openpolsia/pull/191), keys set): Google verification of the sensitive scopes and the YouTube API Services audit (uploads stay private until then).
- [ ] **Reddit** and **Pinterest** posting ([#191](https://github.com/janwilmake/openpolsia/pull/191)): request API access, create the apps, set the secrets named in the PR.
- [ ] **Google Business Profile API**: make sure the access request is sent; Claude builds it once granted.
- [ ] **AI recommendation tracker**: repo secrets `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`; Settings → Actions → "Allow GitHub Actions to create and approve pull requests". The scheduled run fails until then.
- [ ] **ChatGPT app**: OpenAI ID check (Organization settings → Verifications); a Google account for OpenAI's reviewers (send Claude the address).
- [ ] **Newsletter**: optional Turnstile widget (`TURNSTILE_SITE_KEY`, secret `TURNSTILE_SECRET_KEY`); check 20,000 emails a day fits the Resend plan.
- [ ] **Frontier models in apps**: optional daily spend cap on the gateway; top up the AI Gateway credits before they run out.
- [ ] **Agent trial**: decide worker apps for trials and a fourth tier ([agent-first-trial.md](research/agent-first-trial.md)). File the Public Suffix List entry ([psl-submission.md](research/psl-submission.md)).
- [ ] **Legal text**: OK the proposed /privacy and /terms wording in [promises-check.md](research/promises-check.md) (Twilio as a processor, breach notice, sessions, cookies, mail limits; self-serve export and account deletion, live since 8 Dec but the pages still say "email support"); Claude puts it live with the notice.
- [ ] **Test a routine trigger**: a Claude routine with an API trigger, `setRoutineTrigger`, `testRoutineTrigger`; check it has the Firmkit tools.
- [ ] **Stores, your login needed** (Claude has the values): Gemini Connected Apps form, Perplexity connector form, Meta Muse, ClawHub publish script, Kimi, Rakazo, n8n template. Later: Copilot Studio, awesome-copilot.
- [ ] **Listings**: check the MCP Bundles page is published; tick "tested in Cline" ([cline#4515](https://github.com/cline/mcp-marketplace/issues/4515)); awesome-claude-code form opens 20 Dec ([distribution-plan.md](research/distribution-plan.md)).
- [ ] **Phone assistants** ([phone-assistants.md](research/phone-assistants.md)): a Poke Kitchen recipe; ask Pally to recognise Firmkit by name.
- [ ] **Team approvals** (multiplayer step 3, [multiplayer-and-team.md](research/multiplayer-and-team.md)), built conservatively, decide: admins approve live payments and ad campaigns up to a per-member limit (doc: e.g. €500; now the owner only)? Members decide posts and email replies (doc's table; now admins)? A colleague's DMARC-passed email starts the founder_email routine (now internal mail, no routine)?
- [ ] **Stripe**: ask for Stripe Provisioning (hosting) and a Stripe Directory profile.
- [ ] OFAC: EU/UN/UK required, OFAC best-effort via push (decided by Claude as interim) — confirm, or pick a relay/paid API. OFAC's servers refuse Cloudflare (525); `node scripts/ofac-push.mjs` pushes it from a laptop or CI; a daily "OFAC list stale" email after 7 days.

## Claude

- [ ] Mail per brand ([#144](https://github.com/janwilmake/openpolsia/pull/144), open): rebase, review, Email Routing and Resend for firmkit.cloud, deploy.
- [ ] End-to-end tries: Google sign-in on a Firmkit app; the agency flow in live mode with a second Google account; `add-meetings` in a real browser with a host and the waiting room; Export data and Delete account signed in with a spare Google account (the download and the Delete click were checked live only up to the sign-in; the deletion itself ran live through the cron).
- [ ] Skill evals after each recipe change: `node scripts/evals/run.mjs <scenario>` (Claude Code as the founder's Claude on an eval company; `--all` for every skill-*.json, the older ones not run yet).
- [ ] VAT for founders' sales (Stripe Tax, OSS report); newsletter sequences ([business-types.md](research/business-types.md)).
- [ ] Early January: check the first real monthly fee check for December (cron, /admin/metrics), and a test dispute lost after its month ended ([fee-refund-test.md](research/fee-refund-test.md)).
- [ ] Later: a sweep for lost disputes whose webhook never came.
- [ ] After 13 Dec: drop `mail_domain_v1` and `social_account_v1` (Jan OK'd 8 Dec).
- [ ] Split `src/capabilities/hosting/apps.ts` (5,000+ lines).
- [ ] Promises not backed by code ([promises-check.md](research/promises-check.md)): `phone_compliance` and ads rows on company deletion.
- [ ] ChatGPT demo video (5 test cases), after the reviewer login.
- [ ] Monthly, first Monday: installs per store (`?ref=`), mcptop rank.
- [ ] Weekly, until Jan picks a relay or API: `node scripts/ofac-push.mjs` (needs `scripts/opadmin.sh login`).

## Waiting for others

- [ ] TikTok: posting app review (then switch `TIKTOK_CLIENT_KEY`/`_SECRET` to production); confirm scheduled Direct Posts fit the audited UX; ads developer review.
- [ ] Google Ads Basic access; Google Business Profile API access.
- [ ] LinkedIn Community Management API; Meta app review (after the block), with the insights and delete scopes from [#192](https://github.com/janwilmake/openpolsia/pull/192).
- [ ] Store reviews: Claude directory (connector and plugin), Grok, Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b.
- [ ] PRs and issues: Docker MCP Catalog, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye, agentic-awesome-skills, Warp, about 15 awesome lists.
- [ ] Once the repo is older or has stars: VoltAgent and heilcheng skills lists, awesome-opencode, SkillsMP.

## Later

Founders get stuck at traffic, getting paid and delivering; we get them past it with about 15 minutes a day. North star: weekly active founders (WAF, `/admin/metrics`).
Goals: 10 WAF two weeks running by 31 Dec 2026; 10 paying companies and a first outside founder with live sales in January; Q1 2027: 50 WAF, 30 paying, about $1k MRR, 30% week-4 retention.

- Ads at scale: a client account per company, credit lines, Meta 2-tier, Microsoft Aggregator, Paved ([ads.md](research/ads.md)).
- App platform, in order: Vectorize, Queues and Workflows, page content and scraping, apps calling each other (the customer list imports sign-ups with `runAppScript` until then), KV and Cache, Turnstile per app (the survey, waitlist and support recipes use a hidden field and limits until then), contact-form messages as customer email in the company inbox (so `draftReply` and the email routine work for them), Analytics Engine, Email Routing per app, TCP and Hyperdrive, Containers, EU data residency, document processing.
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
