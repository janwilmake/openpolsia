# TODO

What waits on whom. Updated by Claude at the end of every work session; last update 7 Dec 2026 (paid ads research).

## ADS (top priority, Jan)

First-party paid ads: the founder's AI runs ads on **our** ad accounts (the BV resells an "ad management service"), paid from the Firmkit wallet, each campaign approved on a card, with caps and a kill switch. The founder never signs up at an ad network. Research, sources and the legal points: [`research/ads.md`](research/ads.md). In order:

1. [ ] **Entity**: decide with the accountant: W (the existing BV) or a new BV; also the VAT on ad resale and on wallet top-ups. Open **every ad account in the BV's name** from day one (moving verified ad accounts later is painful).
2. [ ] **Meta**: a new Business portfolio for the BV with a clean admin profile (**not** your restricted personal account: a restricted admin taints the portfolio), Business Verification, App Review for `ads_management` Advanced access, and ask Meta about the 2-tier model (child portfolios; the API creates only 5 ad accounts).
3. [ ] **TikTok**: a Business Center for the BV, verify it, register as a developer for TikTok API for Business, plan the prepaid Business Center balance.
4. [ ] **Snapchat**: a Business Manager organization, a card, an OAuth app (self-serve).
5. [ ] **Google**: a manager account and payments profile for the BV, agency verification, brand verification of the Cloud project, then apply for **Basic** API access describing the approval flow (AI proposes, Firmkit checks, founder approves, Firmkit calls Google: our own agency tool, not a "programmatic proxy").
6. [ ] **Microsoft**: open a customer for the BV, then ask sales or the Partner Program for the Aggregator role and invoicing.
7. [ ] **Reddit**: a Business Manager for the BV (ad accounts per founder are then created by hand: an ops step of about 10 minutes).
8. [ ] **LinkedIn**: ask LinkedIn whether a platform may manage many advertisers' accounts; only then the Advertising API access form.
9. [ ] **Fee**: confirm 10% of ad spend (the same as the sales fee).

Later: X, Pinterest, Paved.

**Claude builds** phase 1, the network-agnostic core (advertiser profile, ads wallet rules, campaign card, adapter interface, spend sync and monthly report, kill switch, DSA fields; `research/ads.md`, "Build plan"), then the Snapchat and Reddit adapters as pilots once the BV's accounts exist.

## URGENT (Jan)

- [ ] **Meta block** — your Facebook account is "temporarily blocked" from linking the Firmkit app to the "Code From Anywhere" portfolio (tried from the app and from Business settings, 6 Dec). Instagram and Facebook Pages posting, and Meta app review, wait on it. Do, in order: (1) Facebook → Accounts Center → confirm your identity (ID); (2) Meta Business Support Home → Account Quality → the restriction → Request review; (3) if still blocked, add a trusted second admin with an older, active Facebook account to the portfolio and the app (App roles → Administrators) and let them link it; (4) Claude retries on 8 Dec either way.

## Waiting for Jan

- [ ] **Founders by country in /admin/metrics** (this PR, admin only): review and merge, **apply `migrations/0068_user_country.sql` to the remote D1, then deploy**. The country (Cloudflare's, no IP or city) is stored at sign-up, sign-in and MCP consent, first seen; older founders fill in as they sign in or connect again. /privacy already says it.
- [ ] **Weekly active founders in /admin/metrics** ([#219](https://github.com/janwilmake/openpolsia/pull/219), merged): **apply `migrations/0067_founder_activity.sql` to the remote D1, deploy, then `POST /admin/api/retention/backfill` once** (rolls up the 29 complete days the call log still holds; the daily cron does the same from then on). WAF also heads the daily report's subject.
- [ ] **Domain sales** ([#216](https://github.com/janwilmake/openpolsia/pull/216), off until `DOMAIN_SALES` = `1`): founders buy a domain at Cloudflare Registrar, in their own name, registered in a **separate Cloudflare account** (the "Firmkit AI" account `411eaaa6d6ab4e529d3cc06b48626331`, var `CF_REGISTRAR_ACCOUNT_ID` in wrangler.json; never the platform's account, so the registrar token can't touch openpolsia.com); Cloudflare's price + $3 a year by Stripe Checkout before we register. Done already (6 Dec): `CF_REGISTRAR_TOKEN` (that account only: Registrar Domains Admin + Registrar Sandbox Domains Admin, Zone + DNS write on all its zones), default registrant contact and card on that account. With the token but without the flag, and nothing bought, nothing changes (no page, no crons, no alerts). **Security review first (money)**, then merge, **apply `migrations/0065_domain_sales.sql` to the remote D1**, deploy. Then, in order:
  1. In that account, Domain Registration → Registrations: check the **Domain Registration Agreement** is accepted (needed for the API).
  2. **Sandbox first**: vars `DOMAIN_SALES_SANDBOX` = `1` and `DOMAIN_SALES` = the test company's **id** (ids rather than slugs: a slug can change or be taken by another company later; a comma-separated list: only those companies see it; `1` is everyone); ask Claude in that (Company-plan) company to check a .com (`checkDomain` with a name), open the buy link, register it (sandbox: no Stripe, no charge, no zone). Check: the page (dates, auto-renew), the owner emails, and that Cloudflare took the registrant **phone as E.164** (`+31612345678`, what the create reference says) and the street as one line; if it wants EPP's `+31.612345678`, tell Claude.
  3. Then remove `DOMAIN_SALES_SANDBOX` and buy one cheap real domain yourself: check that www.<domain> and the bare domain go live on the website (its zone in the registrar account, CNAMEs DNS only to `fallback.openpolsia.com`, custom hostnames on openpolsia.com as for any founder's domain), that Cloudflare emails the registrant, and the expiry on the page.
  4. **VAT** (decided: Stripe Tax): with the var `STRIPE_TAX` = `1` (the same flag the pricing PR adds) the domain Checkout has automatic tax, a required billing address and a VAT-id field (EU reverse charge), prices show "excl. VAT"; off-session renewals are taxed through the Tax Calculation API from the address the purchase saved, recorded as tax transactions (reversed on refund). Needs Stripe Tax set up on our Stripe account (origin address, registrations, a default product tax code that fits a domain registration service). Without the flag, no VAT line, as now.
  5. Optional: email Cloudflare's registrar team that we resell registrations with our customers as registrants (DRA §1.2 lets Cloudflare use resellers; ask whether that covers us, when renewals and auth codes come to the API, and whether a renewal price can be read for a registered domain: we charge the renewal price stored at purchase, so a registry price rise costs us the difference until then).
  6. Later, as they come: **transfer-out requests** reach you as an owner alert: send the authorization code within 5 days (ICANN). Also alerts: renewal failures (turn auto-renew off by hand if the alert says so), stuck registrations, and the daily reconcile (domains in that account without a purchase here: domains you register there yourself show up too, so keep that account for sales only).
  7. **The registrar account also hosts AI Gateway** ("Firmkit AI"): `CF_REGISTRAR_TOKEN` has Zone and DNS edit on every zone in it. Keep that account free of our own zones and domains (firmkit.*, openpolsia.*, anything not sold here), or a leaked token could change them.
- [ ] **Email from any address, several domains, inbound routing** ([#213](https://github.com/janwilmake/openpolsia/pull/213)): security review first (shared sending reputation), then merge, **apply `migrations/0064_mail_domains.sql` to the remote D1, then deploy right after** (the old worker keeps working on the new table in between). Up to 3 own domains per company (var `MAIL_DOMAINS_PER_COMPANY`), any address on a verified one for `sendMail`, replies and apps; per address inbox, forward (after the outside address confirms by email) or drop. Decide: refused sender names (postmaster, abuse, hostmaster, mailer-daemon, root, anything with openpolsia/firmkit; billing@ and security@ are allowed); "reject" and "off" are "drop" (Resend has accepted the mail by then, and a bounce would be backscatter); forwards are plain text, only for mail that passed SPF or DKIM and not DMARC fail, never automated mail, 100 a day per company, not billed.
  - [ ] **Resend domain limit** (resend.com/pricing, 6 Dec): Free 3, Pro ($20/$35) 10, Scale ($90 and up) 1,000, the domains add-on +100 for $20 a month (Pro and Scale), Enterprise by contract: more than that, contact Resend (resend.com/enterprise). Our count includes openpolsia.com and openpolsia.app. Set the var `RESEND_DOMAIN_LIMIT` to the plan's number (unset: 10, Pro). You get an alert at 80% and at the limit; founders see "temporarily unavailable" at the limit. With 3 domains per company, Pro fills after 2 to 3 companies: upgrade to Scale before you announce it. The Resend account must hold only openpolsia.com, openpolsia.app and companies' domains (no other domain of yours): setting up a domain whose name is already in our account deletes that copy when no company owns it (the coordinator checks the account).
  - [ ] **Drop `mail_domain_v1` after a week, with Jan's OK** (0064 renamed the old table instead of dropping it).
- [ ] **Cold outreach** ([#218](https://github.com/janwilmake/openpolsia/pull/218)): security review round 3, then merge. Before the deploy: **apply `migrations/0066_outreach.sql` to the remote D1** (the secret `OUTREACH_HASH_KEY` is set; **never rotate it**: the lists would read as empty). Known (no caps): a person whose authenticated mail reached the company (directly or forwarded), a live Stripe buyer who really paid, a confirmed subscriber, and once at the deploy everyone whose mail waited for a reply then. Never outreach: the company's DNS-verified domains, the founder, colleagues who confirmed from the inviteSocial email. Everyone else is a first contact: 20 a day per company (var `OUTREACH_DAILY_LIMIT`, `0` off), 30 a day per founder, 2,000 a day for the platform, one per address per 30 days per founder unless they answered, an opt-out line and link, never after a no, a bounce or a complaint (per founder and a hashed platform list; `POST /admin/api/mail-suppression` looks one up or removes it), stops when the breaker trips (all company mail counts toward it now); a company's outreach pauses on more than 2 bounces in its last 50 or any complaint (`POST /admin/api/company/<id>/outreach {"paused": false}`). Decide: free bookings and form sign-ups count as unknown (a typed address proves nothing); app email (500 a day) has no first-contact rules (proposal in the PR); alignment without the public suffix list (x@github.io vs attacker.github.io passes on Cloudflare's path): add the PSL later?
- [ ] **Google Business Profile API access**: Jan applies (Google's access request form; Claude fills it in Jan's browser, 6 Dec). Decided 6 Dec: apply now, build later (`research/polsia-comparison.md`). Once granted: the API in the Google Cloud project, then Claude builds it.
- [ ] **Legal templates**: have someone read `skills/launch/legal.md` before wave 1 is announced.
- [ ] **Newsletter** (live, [#190](https://github.com/janwilmake/openpolsia/pull/190)): optional Turnstile: one Cloudflare Turnstile widget with hostnames `openpolsia.app` and `firmkit.cloud`, then the var `TURNSTILE_SITE_KEY` and the secret `TURNSTILE_SECRET_KEY`. Check: is 20,000 newsletter emails a day for all companies (`NEWSLETTER_LIMITS.accountDaily`) within our Resend plan with room for sign-in and app email?
- [ ] **Agent-first trial** ([#205](https://github.com/janwilmake/openpolsia/pull/205), off until `AGENT_TRIAL` is `1`; plan: `research/agent-first-trial.md`). Security review fixes are in. Decided 6 Dec:
  - unclaimed trials only on **firmkit.dev** (built);
  - the limits;
  - revoking the trial token at claim.

  To go live:
  - [ ] Review, merge.
  - [x] **DNS for firmkit.dev:** two proxied AAAA `100::` records, `*` and `@` (done 6 Dec; the zone is in the worker's account).
  - [ ] Apply `migrations/0061_agent_trial.sql`, deploy (the `*.firmkit.dev/*` routes come with it), check that `https://x.firmkit.dev/` answers 404.
  - [ ] Set `AGENT_TRIAL` to `1`.

  Still to decide: worker apps (database, AI) for trials, a fourth tier yes or no.
  - [ ] **Public Suffix List** (prepared, not filed: `research/psl-submission.md`, for `openpolsia.app`, `firmkit.cloud` and `firmkit.dev`):
    - extend each domain's registration to 2 years or more;
    - pick the contact address;
    - open the PR at github.com/publicsuffix/list;
    - add the three `_psl` TXT records with its URL, and keep them.
  - Follow-ups:
    - [ ] **Stripe Provisioning**: email provider-request@stripe.com (hosting is a priority category).
    - [ ] **Stripe Directory**: a public Stripe profile, and the MCP listing preview (docs.stripe.com/directory).
    - [ ] Next sign-in route: Link agent identity (beta) or AgentID.
- [ ] **AI in apps 2.0** ([#199](https://github.com/janwilmake/openpolsia/pull/199)): review and merge. Step 1 adds Workers AI models for apps (no setup): speech to text (Whisper, Nova-3), image understanding (Gemma 4, Mistral Small 3.1), gpt-oss-120b; read aloud (Aura 2 en/es) is built but off (`AI_TTS` = `1` turns it on; see "Later" below); Gemma 3 is gone (Cloudflare deprecated it 30 May). Your call: Llama 4 Scout's image input is left out because Meta's licence doesn't grant multimodal Llama to companies based in the EU (one line to add if you read it otherwise).
- [ ] **Frontier models in apps** (live 6 Dec: [#206](https://github.com/janwilmake/openpolsia/pull/206), [#207](https://github.com/janwilmake/openpolsia/pull/207); docs and skill mention them). Claude Haiku/Sonnet 5.5, GPT-6 Luna/GPT-5.5, Gemini 3.5 Flash-Lite/3.1 Pro through the gateway `firmkit-apps` on the "Firmkit AI" account; privacy page names the providers. Spike on the Firmkit company: 6 models, our metered cost matched list price + 5% exactly ($0.0192 in all), token counts reported by every provider (Gemini's thinking counted as output), 1.3 to 8 s an answer; Claude's temperature/top_p refused, max_tokens at least 1024 so a small one leaves room for the thinking. Credits: about $24.98 of $25 left. Optional for Jan: a daily spend cap under the gateway's Policies; Account / AI Gateway / Read on the token (else the per-call check against the gateway's own cost, the `ai_gateway_cost` log lines, is skipped); top up before the credits run out (calls fail then).
- [ ] **Free → trial → paid** (PR: trial offer at every paywall, the funnel in /admin/metrics, sign-ups that save on free; decided 6 Dec): review, then **apply `migrations/0063_trial_funnel.sql`** (0061 is #205's, 0062 #211's), deploy, and once `POST /admin/api/trial-funnel/backfill` (trials and their ends from Stripe, live sites from the company DOs, paid from revenue_event). One trial per founder (decided 6 Dec, built). The day-1 trial emails (part 3) wait for your OK on the texts.
- [ ] **Social posting apps** (X, LinkedIn, Bluesky, Threads and TikTok (sandbox) are live):
  - [ ] **Images on X, LinkedIn and Bluesky** (PR "Images on X, LinkedIn, Bluesky; files by path"): review, merge, deploy (no migration). X now asks for the `media.write` scope: check the X app (developer portal → the app → User authentication settings) is "Read and write" so X grants it. **Every X account connected before this deploy must connect again** (`connectSocial x`) to post images; until then an X post with an image says so at proposal and refuses at approval (text-only posts keep working). Then one real test post with an image on each of X, LinkedIn (profile) and Bluesky.
  - [ ] **Meta** Instagram + Facebook Pages ([#181](https://github.com/janwilmake/openpolsia/pull/181)): use case settings and the secrets `INSTAGRAM_APP_ID`/`INSTAGRAM_APP_SECRET`, `META_APP_ID`/`META_APP_SECRET` (your password when Meta asks). Link the app to the verified business portfolio (retry 8 Dec), then app review with screencasts.
  - [ ] **LinkedIn company pages** (code ready, [#186](https://github.com/janwilmake/openpolsia/pull/186); off until `LINKEDIN_PAGES` is `1`): LinkedIn only grants the Community Management API to a **new** developer app with no other product, so create a second LinkedIn app (same company page as the first), request "Community Management API" (Development tier first; Standard tier later needs a screencast of connecting a page and posting). Scopes used: `w_organization_social r_organization_admin`. Redirect URLs `https://openpolsia.com/connect/linkedin_page/callback` and `https://firmkit.cc/connect/linkedin_page/callback`. Once approved: secrets `LINKEDIN_PAGES_CLIENT_ID` and `LINKEDIN_PAGES_CLIENT_SECRET`, var `LINKEDIN_PAGES` = `1`.
  - [ ] **YouTube** ([#191](https://github.com/janwilmake/openpolsia/pull/191)): Google Cloud project → enable YouTube Data API v3; OAuth client (Web application) with redirect URIs `https://openpolsia.com/connect/youtube/callback` and `https://firmkit.cc/connect/youtube/callback`; consent screen scopes `youtube.upload` and `youtube.readonly` (sensitive: Google verification). Then the secrets `YOUTUBE_CLIENT_ID`/`YOUTUBE_CLIENT_SECRET` (the sign-in client's values work too, if you add the URIs and the API there). Then the YouTube API Services audit, or every upload stays private. Quota: uploads have their own bucket, 100 a day per project (the platform cap `youtube_upload` is 100, shared by every company); for more, the audit's quota extension form, then raise the cap in `src/platform/caps.ts`.
  - [ ] **Reddit** ([#191](https://github.com/janwilmake/openpolsia/pull/191)): request API access (Responsible Builder Policy, Reddit's developer support form), then a "web app" at reddit.com/prefs/apps with redirect URIs `https://openpolsia.com/connect/reddit/callback` and `https://firmkit.cc/connect/reddit/callback` (scopes `submit identity`). Then `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, and `REDDIT_APP_OWNER` (your Reddit username, for the User-Agent).
  - [ ] **Pinterest** ([#191](https://github.com/janwilmake/openpolsia/pull/191)): developers.pinterest.com app, redirect URIs `https://openpolsia.com/connect/pinterest/callback` and `https://firmkit.cc/connect/pinterest/callback`, scopes `boards:read pins:write user_accounts:read`. Then `PINTEREST_CLIENT_ID`/`PINTEREST_CLIENT_SECRET`; `PINTEREST_SANDBOX=1` while the app has Trial access (Pins in the sandbox only), removed once Standard access is granted (needs a demo video).
  - [ ] Telegram and Discord ([#191](https://github.com/janwilmake/openpolsia/pull/191)) need nothing: on with the deploy.
  - [ ] **Scheduling, threads, listPosts, deletePost, numbers per post** ([#192](https://github.com/janwilmake/openpolsia/pull/192)): review and merge (no migration). For numbers and deleting, request at app review: Threads `threads_manage_insights` + `threads_delete` (+ `threads_manage_replies` if replies get refused), Instagram `instagram_business_manage_insights`, Facebook `read_insights` + `pages_manage_engagement`; then add them to `META_SCOPES` / the Login configuration. LinkedIn post numbers need Member Post Analytics (partner-only); TikTok's need `video.list` (not built).
  - [ ] **Team accounts** ([#196](https://github.com/janwilmake/openpolsia/pull/196)): several accounts per network, colleagues connect their own by an invite link (`inviteSocial`) and approve posts for their account by email. Review (it posts from colleagues' accounts), then **apply `migrations/0060_social_team.sql` to the remote D1 and deploy right after** (in between, connecting an account fails with "try again in a minute"; posting, renewing and disconnecting keep working). Decide: invite links work 7 days, each network once (not one account in all); a colleague's email gets posts only once they confirmed it from the invite email we send; TikTok isn't offered to colleagues; a company posts at most 3 accounts' worth a day per network.
  - [ ] **Drop `social_account_v1` after a week, with Jan's OK** (0060 renamed the old table instead of dropping it; disconnects and company deletions already delete their rows from it).
  - [ ] **TikTok and scheduled posts** (#192): confirm with TikTok that a scheduled Direct Post fits the audited UX (the founder sees the consent line and chooses the settings at approval; the video goes out later, with creator info asked again then). Until then, keep TikTok out of scheduled cards if the audit asks for posting at the click.
- [ ] **Tool waves** (`research/tools-roi.md`, re-sorted by platform or recipe; waves 1 to 9 done): OK the next order (AI in apps 2.0 and social team accounts in progress, then recipe batches A and B, then VAT, Google login for apps, domains); keep the slow approvals going (Meta app review, LinkedIn page API).
- [ ] **AI recommendation tracker** (merged): add 3 repository secrets (Settings > Secrets and variables > Actions): `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY` (a missing one is skipped). Also tick Settings > Actions > General > "Allow GitHub Actions to create and approve pull requests", or the monthly run only pushes a branch. Then Actions > AI recommendation tracker > Run workflow once to see the first report. About $10 a month (162 answers with web search; capped at $20 a run).
- [ ] **OpenAI ID check** (Jan, later): platform.openai.com → Organization settings → Verifications → Individual → Start (ID + selfie; Business with W's KvK is slower). Needed to submit the ChatGPT app, the biggest distribution step left.
- [ ] **ChatGPT reviewer login** (Jan, later): recommended A: create a separate Google account for OpenAI's reviewers (needs a phone number), send Claude the address; Claude sets up a demo company and fills the submission.
- [ ] **MCP Bundles**: check the Firmkit bundle page is published.
- [ ] **Cline marketplace** ([issue #4515](https://github.com/cline/mcp-marketplace/issues/4515)): tick "tested in Cline" once you tried it.
- [ ] **awesome-claude-code**: the form opens 20 Dec (values in `research/distribution-plan.md`).
- [ ] **Read /terms and /privacy** (live) and check the promises not backed by code: 30-day notices, 18+, pausing mail after complaints.
- [ ] **Decide**: email founders about the move and the lower tiered fee? (Decided 6 Dec: mirror repo skipped.)
- [ ] **Lost disputes: no Firmkit fee** ([#211](https://github.com/janwilmake/openpolsia/pull/211)): review (moves money), then **apply `migrations/0062_stripe_dispute_lost.sql` to the remote D1 and deploy right after** (its time is the start: disputes lost before keep the fee; without it none go back). A lost dispute counts like a refund: the fee on it goes back at once for this month's payments, with the monthly refund for earlier months. /terms says so. Later (Claude): a sweep for lost disputes whose webhook never came (now they rely on Stripe's 3 days of retries).
- [ ] **Before 2 Jan**: test one month of fee refunds in Stripe test mode (expanded charge list), with one lost test dispute (after #211).
- [ ] **Test a routine trigger**: a Claude routine with an API trigger, `setRoutineTrigger`, then `testRoutineTrigger`; check the run has the Firmkit tools.
- [ ] **Second ring of stores, your login needed** (values to paste: `stores2/b1` and `b2` notes in the session scratchpad, or ask Claude):
  - [ ] **Gemini app (Connected Apps)**: interest form at https://connected.google.com/console/help/?apply
  - [ ] **Perplexity**: https://pplx.ai/connector-form-submission (long form, needs a reviewer test account)
  - [ ] **Meta Muse**: https://platform.muse.ai → Submit a connector (business verification; leave the Stripe write tools out)
  - [ ] **ClawHub**: run the publish script Claude prepared (GitHub device login), publishes the six skills as `firmkit-<skill>`
  - [ ] **Kimi**: Kimi Work → Plugin Builder with the firmkit-agent repo → test → ZIP → Moonshot form
  - [ ] **Rakazo**: test the plugin in Rakazo, then https://rakazo.com/plugins/submit
  - [ ] **n8n**: creator account, then one workflow template using the MCP Client Tool
  - [ ] Later: Microsoft Copilot Studio (Partner Center), awesome-copilot (needs a root plugin.json in firmkit-agent; Claude can add it)

## In progress (Claude)

- [ ] **Agent-first trial** ([#205](https://github.com/janwilmake/openpolsia/pull/205)): `POST /trial` gives an agent a trial company and a bearer token without a sign-in; its previews are only on firmkit.dev; the founder keeps it with a claim link. Locked until then: live apps, domains, email, posts, Stripe, secrets. Later, once Jan decides:
  - Link agent identity on `POST /trial` (a verified email: the claim link by email, higher limits);
  - an OAuth "Try without an account" button for claude.ai and ChatGPT;
  - the trial tier for worker apps.
- [ ] **Landing page design + visual QA** (recipe, [#214](https://github.com/janwilmake/openpolsia/pull/214); our answer to Polsia's "Better Landing Page Design"): start-my-business picks a design direction from the idea, starts from a small template with CSS motion (`landing-page.md`), and screenshots the preview on desktop and phone before every `promoteApp` (at most 3 rounds of fixes); launch does the same. Skill text only, no new tool. After merge: run the evals `skill-start-my-business` and `skill-start-my-business-landing`.

- [ ] **/agents: logo grid** (PR open): "Pick your AI" is logo + name tiles only; the table below keeps the details. Done before it: landing page's Other AI clients, Also works in, /features (#195); client pages, capability pages, /agents, sitemap (#194).

- [ ] **src/ in folders** ([#182](https://github.com/janwilmake/openpolsia/pull/182)): `src/` into `platform/`, `mcp/` and `capabilities/<name>/`, move-only, plus a separate commit with the review fixes of #181. Merged; #166 is rebased on it, #144 still to do. Next, its own PR: split `apps.ts`.
- [ ] **Wallet**: each paid company includes $50 usage a month (was $20); one wallet per account for the rest, top-ups from $10, optional auto-recharge, a monthly wallet cap per company. Review before merge (money).
- [ ] **Billing link**: `/billing` on both brands (Stripe portal or subscribe); `createCompany` and the `billing` tool give it.
- [ ] **Meta social posting** ([#181](https://github.com/janwilmake/openpolsia/pull/181), merged): its review fixes (expired link on the Page pick, revoke while a Page choice is open, media types, one wait limit per carousel, deletion wording) are in #182.
Top 5, decided 6 Dec:
- [ ] Social: scheduling, analytics, listPosts/deletePost, X threads; more networks (YouTube, Reddit, Pinterest, Telegram, Discord); Mastodon + LinkedIn pages ([#186](https://github.com/janwilmake/openpolsia/pull/186), review fixes); newsletter (wave 7).

- [ ] ChatGPT demo video (5 test cases in ChatGPT), after the reviewer login.
- [ ] Mail per brand ([#144](https://github.com/janwilmake/openpolsia/pull/144)): retest support@firmkit.cc on 7 Dec (Fastmail blocks the brand-new domain for now), rebase, review, Email Routing on firmkit.cloud, Resend verify for firmkit.cloud, deploy.
- [ ] Monthly, first Monday: installs per store (`?ref=`), mcptop rank (`research/distribution-plan.md`). Whether Claude/ChatGPT/Perplexity name Firmkit is automatic once the tracker is merged: read the report PR it opens (`research/ai-recommend/`).

## Waiting for others

- TikTok: app review of the production app (submitted 6 Dec with the new demo video). After approval, switch `TIKTOK_CLIENT_KEY`/`TIKTOK_CLIENT_SECRET` to production.
- Store reviews: Claude directory (connector and plugin), Grok + Grok Bot + Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b list.
- Skills: listed on skills.sh; PR on sickn33/agentic-awesome-skills; Warp gallery issue.
- PRs and issues: Docker MCP Catalog, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye remote list and about 15 awesome lists.

## Waiting for the repo to age (stars or 14 to 30 days)

- awesome-agent-skills lists (VoltAgent, heilcheng), awesome-opencode, SkillsMP; Gemini CLI gallery picks the repo up by itself.

## Wishlist (when there's budget)

- **AI visibility tracking in the real apps**: Promptwatch (from $95/mo; scrapes ChatGPT, Claude, Claude Code, Gemini, Perplexity, Copilot and AI Overviews per country) or Otterly.AI Lite ($29/mo, no Claude). Until then the free fallback is our API tracker (`scripts/ai-recommend-check.ts`, needs 3 API keys as repo secrets, about $10/mo).
- **The firmkit.ai domain.**
- **Paid distribution**: MCP Market remote listing ($69), sponsored slots in founder and AI newsletters, small ad tests once `?ref` funnels show what converts.

## After a bunch more tools

- Demo companies, short videos, Show HN, Reddit, Product Hunt, build in public (`research/distribution-plan.md`).
- Image generation in apps: only after moderation of prompts and pictures, and the EU AI Act marking of AI-made images (machine-readable, Art. 50); then Workers AI's image models. Not in anything the Claude directory reviews until then.
- Read aloud in apps (Aura 2, built in #199, off until `AI_TTS` = `1`): EU AI Act Art. 50(2) may require machine-readable marking of synthetic audio (from 2 Aug 2026 for providers). Decide whether we, Cloudflare or the founder is the provider and how to mark (metadata in the MP3, an inaudible watermark, or a spoken/visible label), then turn it on and add it to the skill and docs.

## Done this week

- 7 Dec: paid ads research (`research/ads.md`): first-party through our own ad accounts in a BV, the legal and VAT points, 10 networks ranked, the build plan; ADS on top of this file, ads first in ROADMAP.
- 6 Dec: Polsia comparison (`research/polsia-comparison.md`), `/vs/polsia` table with social, posting, media, landing design, domains, test mode, cold outreach, Google Business and ads; decisions in ROADMAP and `research/tools-roi.md` (cold outreach as recipe batch C).
- 6 Dec: principle "platform or recipe" landed (README, `research/tools-roi.md` re-sorted, ROADMAP).
- 6 Dec (night): weekly review reminders live (#166, first run 07:00 UTC), SEO basics live (#187), new post card (#185), upload link fix (#184), TikTok demo video + review submitted.
- 6 Dec: wallet events on the Stripe webhook, mail events on the Resend webhook, the Browser Rendering token (PDFs, screenshots), and `RECONCILE_OK` on (the wallet pays past the included $50).
- Live: email from apps with attachments (#170), social posting with Bluesky now and LinkedIn/X once keys are set (#172), AI + PDFs/screenshots in apps (#173), booking (#171), downloads + `copyFile` (#169), wave 1 launch kit (#168), onboarding (#165), funnel per store (#161), pages per AI client (#157).
