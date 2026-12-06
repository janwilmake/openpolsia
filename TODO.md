# TODO

What waits on whom. Updated by Claude at the end of every work session; last update 6 Dec 2026 (late night).

## Waiting for Jan

- [ ] **Approvals post card** ([#185](https://github.com/janwilmake/openpolsia/pull/185)): the post card redone (video inline, chips, one Post click with a loading state, Posted with links or Retry). Look it over and merge and deploy; it also changes the signed media link (byte ranges, CORP, images by path).
- [ ] **Legal templates**: have someone read `skills/launch/legal.md` before wave 1 is announced.
- [ ] **Weekly review reminders** ([#166](https://github.com/janwilmake/openpolsia/pull/166)): texts OK'd; rebased on main and in the company's brand (Firmkit's from "Firmkit <noreply@openpolsia.com>" until firmkit.cloud is verified at Resend). Review and merge; apply `migrations/0052_weekly_review.sql` to the remote D1 before deploying. The first 07:00 UTC run after the deploy sends up to 300 (oldest companies first, mostly "Connect <company> to your AI" to every founder who never connected), then up to 300 a day until that backlog is through.
- [ ] **Free plan**: allow a real sign-up form on free, so every new founder's first site has one?
- [ ] **Social posting apps** (the code is ready and off until the keys are set; Bluesky needs no app):
  - [ ] **X** developer app: OAuth 2.0, confidential client (Web App), scopes `tweet.read tweet.write users.read offline.access`, callback URLs `https://openpolsia.com/connect/x/callback` and `https://firmkit.cc/connect/x/callback`. Then the secrets `X_CLIENT_ID` and `X_CLIENT_SECRET`.
  - [ ] **LinkedIn** app: products "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn" (scopes `openid profile w_member_social`), redirect URLs `https://openpolsia.com/connect/linkedin/callback` and `https://firmkit.cc/connect/linkedin/callback`. Then the secrets `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET`.
  - [ ] **Meta** (Threads, Instagram, Facebook Pages; [#181](https://github.com/janwilmake/openpolsia/pull/181)): one Meta app with three use cases. Per use case: redirect URIs `https://openpolsia.com/connect/<threads|instagram|facebook>/callback` and the same on `https://firmkit.cc`; deauthorize URL `https://openpolsia.com/connect/meta/deauthorize`; data deletion URL `https://openpolsia.com/connect/meta/data-deletion`. Then the secrets `THREADS_APP_ID`/`THREADS_APP_SECRET`, `INSTAGRAM_APP_ID`/`INSTAGRAM_APP_SECRET`, `META_APP_ID`/`META_APP_SECRET`. Business verification + app review (screencasts per permission: the PR body says what to show).
  - [ ] **YouTube** (PR "Social posting on YouTube, Reddit, Pinterest, Telegram and Discord"): Google Cloud project → enable YouTube Data API v3; OAuth client (Web application) with redirect URIs `https://openpolsia.com/connect/youtube/callback` and `https://firmkit.cc/connect/youtube/callback`; consent screen scopes `youtube.upload` and `youtube.readonly` (sensitive: Google verification). Then the secrets `YOUTUBE_CLIENT_ID`/`YOUTUBE_CLIENT_SECRET` (the sign-in client's values work too, if you add the URIs and the API there). Then the YouTube API Services audit, or every upload stays private.
  - [ ] **Reddit**: request API access (Responsible Builder Policy, Reddit's developer support form), then a "web app" at reddit.com/prefs/apps with redirect URIs `https://openpolsia.com/connect/reddit/callback` and `https://firmkit.cc/connect/reddit/callback` (scopes `submit identity`). Then `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, and `REDDIT_APP_OWNER` (your Reddit username, for the User-Agent).
  - [ ] **Pinterest**: developers.pinterest.com app, redirect URIs `https://openpolsia.com/connect/pinterest/callback` and `https://firmkit.cc/connect/pinterest/callback`, scopes `boards:read pins:write user_accounts:read`. Then `PINTEREST_CLIENT_ID`/`PINTEREST_CLIENT_SECRET`; `PINTEREST_SANDBOX=1` while the app has Trial access (Pins in the sandbox only), removed once Standard access is granted (needs a demo video).
  - [ ] Telegram and Discord need nothing: on with the deploy.
  - [ ] Later: LinkedIn Community Management API (company pages), TikTok audit.
- [ ] **Tool waves** (`research/tools-roi.md`): OK the order (1 launch kit + legal pages + invoices, 2 email from apps, 3 downloads, 4 AI in apps, 5 screenshots/PDFs, 6 social posting, 7 newsletter, 8 booking, …); start the slow approvals now (Meta app review, TikTok audit, X developer app, LinkedIn page API).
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

- [ ] **src/ in folders** ([#182](https://github.com/janwilmake/openpolsia/pull/182)): `src/` into `platform/`, `mcp/` and `capabilities/<name>/`, move-only, plus a separate commit with the review fixes of #181. Merged; #166 is rebased on it, #144 still to do. Next, its own PR: split `apps.ts`.
- [ ] **Wallet**: each paid company includes $50 usage a month (was $20); one wallet per account for the rest, top-ups from $10, optional auto-recharge, a monthly wallet cap per company. Review before merge (money).
- [ ] **Billing link**: `/billing` on both brands (Stripe portal or subscribe); `createCompany` and the `billing` tool give it.
- [ ] **Meta social posting** ([#181](https://github.com/janwilmake/openpolsia/pull/181), merged): its review fixes (expired link on the Page pick, revoke while a Page choice is open, media types, one wait limit per carousel, deletion wording) are in #182.
Top 5, decided 6 Dec:
- [ ] Weekly routine 100%: the routine mails the founder; nudge emails until it is set up (texts OK'd; #166 waits for merge and deploy).

- [ ] ChatGPT demo video (5 test cases in ChatGPT), after the reviewer login.
- [ ] Mail per brand ([#144](https://github.com/janwilmake/openpolsia/pull/144)): retest support@firmkit.cc on 7 Dec (Fastmail blocks the brand-new domain for now), rebase, review, Email Routing on firmkit.cloud, Resend verify for firmkit.cloud, deploy.
- [ ] Monthly, first Monday: installs per store (`?ref=`), mcptop rank, whether Claude/ChatGPT/Perplexity name Firmkit (`research/distribution-plan.md`).

## Waiting for others

- Store reviews: Claude directory (connector and plugin), Grok + Grok Bot + Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b list.
- Skills: listed on skills.sh; PR on sickn33/agentic-awesome-skills; Warp gallery issue.
- PRs and issues: Docker MCP Catalog, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye remote list and about 15 awesome lists.

## Waiting for the repo to age (stars or 14 to 30 days)

- awesome-agent-skills lists (VoltAgent, heilcheng), awesome-opencode, SkillsMP; Gemini CLI gallery picks the repo up by itself.

## After a bunch more tools

- Demo companies, short videos, Show HN, Reddit, Product Hunt, build in public (`research/distribution-plan.md`).

## Done this week

- 6 Dec: wallet events on the Stripe webhook, mail events on the Resend webhook, the Browser Rendering token (PDFs, screenshots), and `RECONCILE_OK` on (the wallet pays past the included $50).
- Live: email from apps with attachments (#170), social posting with Bluesky now and LinkedIn/X once keys are set (#172), AI + PDFs/screenshots in apps (#173), booking (#171), downloads + `copyFile` (#169), wave 1 launch kit (#168), onboarding (#165), funnel per store (#161), pages per AI client (#157).
