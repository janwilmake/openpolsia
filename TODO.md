# TODO

What waits on whom. Updated by Claude at the end of every work session; last update 6 Dec 2026 (late night).

## Waiting for Jan

- [ ] **Legal templates**: have someone read `skills/launch/legal.md` before wave 1 is announced.
- [ ] **Newsletter** (live, [#190](https://github.com/janwilmake/openpolsia/pull/190)): optional Turnstile: one Cloudflare Turnstile widget with hostnames `openpolsia.app` and `firmkit.cloud`, then the var `TURNSTILE_SITE_KEY` and the secret `TURNSTILE_SECRET_KEY`. Check: is 20,000 newsletter emails a day for all companies (`NEWSLETTER_LIMITS.accountDaily`) within our Resend plan with room for sign-in and app email?
- [ ] **AI in apps 2.0** ([#199](https://github.com/janwilmake/openpolsia/pull/199)): review and merge. Step 1 adds Workers AI models for apps (no setup): speech to text (Whisper, Nova-3), image understanding (Gemma 4, Mistral Small 3.1), gpt-oss-120b; read aloud (Aura 2 en/es) is built but off (`AI_TTS` = `1` turns it on; see "Later" below); Gemma 3 is gone (Cloudflare deprecated it 30 May). Your call: Llama 4 Scout's image input is left out because Meta's licence doesn't grant multimodal Llama to companies based in the EU (one line to add if you read it otherwise).
- [ ] **Frontier models in apps** (Claude, GPT, Gemini through AI Gateway, step 2 of the PR above; code ready, off until `AI_GATEWAY_ID` is set). Ideally on a **separate Cloudflare account**, so a suspension over a provider's terms never touches hosting:
  1. Sign up a second Cloudflare account at https://dash.cloudflare.com/sign-up (another address, e.g. jan+ai@...). In it: Manage Account → Billing → add a credit or debit card as the primary payment method (not PayPal, Apple Pay or Google Pay).
  2. AI → AI Gateway → Create Gateway, name `firmkit-apps`. In its Settings: Logs **off**, so no request or response bodies (prompts, customer text) are stored; Unified Billing requests are logged anyway with metadata, tokens and cost but never bodies, which is all the cost check reads (the code also sends `cf-aig-collect-log-payload: false`). Leave "Require provider credentials" off (it would block Unified Billing).
  3. AI Gateway page → Credits Available → Manage → Top-up credits → $25 → Confirm and pay (you're charged $26.25: the 5% fee). Optional: "Setup auto top-up credits" with a low threshold.
  4. Optional safety net: the gateway → Policies → a spend cap per day for the whole gateway.
  5. My Profile → API Tokens → Create Token → Custom token: permissions Account / Workers AI / Read and Account / AI Gateway / Read, account resources: only the new account. Copy the token.
  6. Copy the new account's ID: the 32 characters after dash.cloudflare.com/ in the address bar while you are in that account.
  7. In this repo: `npx wrangler secret put AI_GATEWAY_TOKEN --env prod` (paste the token); give Claude the account ID, and Claude adds `AI_GATEWAY_ID` = `firmkit-apps` and `AI_GATEWAY_ACCOUNT_ID` to the prod vars.
  Then Claude runs a 1-hour spike before founders see it: each model a few calls of different sizes from a test company, comparing our metered cost with the gateway's (the `ai_gateway_cost` log lines), and checking each provider's answer shape. Only then do the docs and skill mention these models.
  Before turning it on for founders: /privacy (both brands) must name Anthropic, OpenAI and Google as recipients of app data sent to their models (through Cloudflare AI Gateway).
- [ ] **Free plan**: allow a real sign-up form on free, so every new founder's first site has one?
- [ ] **Social posting apps** (X, LinkedIn, Bluesky, Threads and TikTok (sandbox) are live):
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
- [ ] **Name**: Firmkit everywhere (README, roadmap) instead of "Open Polsia"?
- [ ] **OpenAI ID check**: platform.openai.com → Organization settings → Verifications → Start (Individual, or Business for W). Needed to submit the ChatGPT app.
- [ ] **ChatGPT reviewer login**: A (a separate Google account for reviewers) or B (a password login, about 1 day of work).
- [ ] **MCP Bundles**: check the Firmkit bundle page is published.
- [ ] **Cline marketplace** ([issue #4515](https://github.com/cline/mcp-marketplace/issues/4515)): tick "tested in Cline" once you tried it.
- [ ] **awesome-claude-code**: the form opens 20 Dec (values in `research/distribution-plan.md`).
- [ ] **Read /terms and /privacy** (live) and check the promises not backed by code: 30-day notices, 18+, pausing mail after complaints.
- [ ] **Decide**: email founders about the move and the lower tiered fee? Count lost disputes like refunds (no fee)?
- [ ] **Say go or no**: mirror this repo to `firmkit-ai/firmkit` with a GitHub Action and a deploy key.
- [ ] **Before 2 Jan**: test one month of fee refunds in Stripe test mode (expanded charge list).
- [ ] **Test a routine trigger**: a Claude routine with an API trigger, `setRoutineTrigger`, then `testRoutineTrigger`; check the run has the Firmkit tools.
- [ ] Later, your call: MCP Market remote listing ($69).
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

- [ ] **/agents: logo grid** (PR open): "Pick your AI" is logo + name tiles only; the table below keeps the details. Done before it: landing page's Other AI clients, Also works in, /features (#195); client pages, capability pages, /agents, sitemap (#194).

- [ ] **src/ in folders** ([#182](https://github.com/janwilmake/openpolsia/pull/182)): `src/` into `platform/`, `mcp/` and `capabilities/<name>/`, move-only, plus a separate commit with the review fixes of #181. Merged; #166 is rebased on it, #144 still to do. Next, its own PR: split `apps.ts`.
- [ ] **Wallet**: each paid company includes $50 usage a month (was $20); one wallet per account for the rest, top-ups from $10, optional auto-recharge, a monthly wallet cap per company. Review before merge (money).
- [ ] **Billing link**: `/billing` on both brands (Stripe portal or subscribe); `createCompany` and the `billing` tool give it.
- [ ] **Meta social posting** ([#181](https://github.com/janwilmake/openpolsia/pull/181), merged): its review fixes (expired link on the Page pick, revoke while a Page choice is open, media types, one wait limit per carousel, deletion wording) are in #182.
Top 5, decided 6 Dec:
- [ ] Social: scheduling, analytics, listPosts/deletePost, X threads; more networks (YouTube, Reddit, Pinterest, Telegram, Discord); Mastodon + LinkedIn pages ([#186](https://github.com/janwilmake/openpolsia/pull/186), review fixes); newsletter (wave 7).

- [ ] ChatGPT demo video (5 test cases in ChatGPT), after the reviewer login.
- [ ] Mail per brand ([#144](https://github.com/janwilmake/openpolsia/pull/144)): retest support@firmkit.cc on 7 Dec (Fastmail blocks the brand-new domain for now), rebase, review, Email Routing on firmkit.cloud, Resend verify for firmkit.cloud, deploy.
- [ ] Monthly, first Monday: installs per store (`?ref=`), mcptop rank, whether Claude/ChatGPT/Perplexity name Firmkit (`research/distribution-plan.md`).

## Waiting for others

- TikTok: app review of the production app (submitted 6 Dec with the new demo video). After approval, switch `TIKTOK_CLIENT_KEY`/`TIKTOK_CLIENT_SECRET` to production.
- Store reviews: Claude directory (connector and plugin), Grok + Grok Bot + Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b list.
- Skills: listed on skills.sh; PR on sickn33/agentic-awesome-skills; Warp gallery issue.
- PRs and issues: Docker MCP Catalog, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye remote list and about 15 awesome lists.

## Waiting for the repo to age (stars or 14 to 30 days)

- awesome-agent-skills lists (VoltAgent, heilcheng), awesome-opencode, SkillsMP; Gemini CLI gallery picks the repo up by itself.

## After a bunch more tools

- Demo companies, short videos, Show HN, Reddit, Product Hunt, build in public (`research/distribution-plan.md`).
- Image generation in apps: only after moderation of prompts and pictures, and the EU AI Act marking of AI-made images (machine-readable, Art. 50); then Workers AI's image models. Not in anything the Claude directory reviews until then.
- Read aloud in apps (Aura 2, built in #199, off until `AI_TTS` = `1`): EU AI Act Art. 50(2) may require machine-readable marking of synthetic audio (from 2 Aug 2026 for providers). Decide whether we, Cloudflare or the founder is the provider and how to mark (metadata in the MP3, an inaudible watermark, or a spoken/visible label), then turn it on and add it to the skill and docs.

## Done this week

- 6 Dec: principle "platform or recipe" landed (README, `research/tools-roi.md` re-sorted, ROADMAP).
- 6 Dec (night): weekly review reminders live (#166, first run 07:00 UTC), SEO basics live (#187), new post card (#185), upload link fix (#184), TikTok demo video + review submitted.
- 6 Dec: wallet events on the Stripe webhook, mail events on the Resend webhook, the Browser Rendering token (PDFs, screenshots), and `RECONCILE_OK` on (the wallet pays past the included $50).
- Live: email from apps with attachments (#170), social posting with Bluesky now and LinkedIn/X once keys are set (#172), AI + PDFs/screenshots in apps (#173), booking (#171), downloads + `copyFile` (#169), wave 1 launch kit (#168), onboarding (#165), funnel per store (#161), pages per AI client (#157).
