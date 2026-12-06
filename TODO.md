# TODO

What waits on whom. Updated by Claude at the end of every work session; last update 6 Dec 2026 (night, Mastodon and LinkedIn pages).

## Waiting for Jan

- [ ] **Usage wallet** ([#177](https://github.com/janwilmake/openpolsia/pull/177)): review and merge; apply `migrations/0055_wallet.sql` to the remote D1; on the existing Stripe webhook (`/api/webhooks/stripe`) add the events `checkout.session.async_payment_succeeded`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed` (`checkout.session.completed` is there already); read the new "Usage credit" paragraph in /terms. Wallet spending only runs with `RECONCILE_OK` "true" (now "false"): until then paid companies stop at the included $50 and the wallet says "paused".
- [ ] **PDFs and screenshots**: create a Cloudflare API token with "Browser Rendering: Edit" on the account and give it to Claude for `wrangler secret put CF_BROWSER_TOKEN --env prod`. AI in apps is live already; without the token env.BROWSER and `screenshotPage` answer "not available right now".
- [ ] **Resend webhook**: add `email.sent`, `email.delivered`, `email.bounced`, `email.complained`, `email.suppressed` and `email.failed` to the existing webhook (`https://openpolsia.com/webhooks/resend-inbound`, same signing secret), so email from apps sees bounces and complaints.
- [ ] **Legal templates**: have someone read `skills/launch/legal.md` before wave 1 is announced.
- [ ] **Weekly review reminders** ([#166](https://github.com/janwilmake/openpolsia/pull/166)): OK the reminder email text (at most 4 per gap, 8 in total, stop link) before it goes live.
- [ ] **Free plan**: allow a real sign-up form on free, so every new founder's first site has one?
- [ ] **Social posting apps** (the code is ready and off until the keys are set; Bluesky needs no app):
  - [ ] **X** developer app: OAuth 2.0, confidential client (Web App), scopes `tweet.read tweet.write users.read offline.access`, callback URLs `https://openpolsia.com/connect/x/callback` and `https://firmkit.cc/connect/x/callback`. Then the secrets `X_CLIENT_ID` and `X_CLIENT_SECRET`.
  - [ ] **LinkedIn** app: products "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn" (scopes `openid profile w_member_social`), redirect URLs `https://openpolsia.com/connect/linkedin/callback` and `https://firmkit.cc/connect/linkedin/callback`. Then the secrets `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET`.
  - [ ] **Meta** (Threads, Instagram, Facebook Pages; [#181](https://github.com/janwilmake/openpolsia/pull/181)): one Meta app with three use cases. Per use case: redirect URIs `https://openpolsia.com/connect/<threads|instagram|facebook>/callback` and the same on `https://firmkit.cc`; deauthorize URL `https://openpolsia.com/connect/meta/deauthorize`; data deletion URL `https://openpolsia.com/connect/meta/data-deletion`. Then the secrets `THREADS_APP_ID`/`THREADS_APP_SECRET`, `INSTAGRAM_APP_ID`/`INSTAGRAM_APP_SECRET`, `META_APP_ID`/`META_APP_SECRET`. Business verification + app review (screencasts per permission: the PR body says what to show).
  - [ ] **LinkedIn company pages** (code ready, [#186](https://github.com/janwilmake/openpolsia/pull/186); off until `LINKEDIN_PAGES` is `1`): LinkedIn only grants the Community Management API to a **new** developer app with no other product, so create a second LinkedIn app (same company page as the first), request "Community Management API" (Development tier first; Standard tier later needs a screencast of connecting a page and posting). Scopes used: `w_organization_social r_organization_admin`. Redirect URLs `https://openpolsia.com/connect/linkedin_page/callback` and `https://firmkit.cc/connect/linkedin_page/callback`. Once approved: secrets `LINKEDIN_PAGES_CLIENT_ID` and `LINKEDIN_PAGES_CLIENT_SECRET`, var `LINKEDIN_PAGES` = `1`.
  - [ ] **Mastodon** ([#186](https://github.com/janwilmake/openpolsia/pull/186)): nothing to register (our app is registered on each server the first time a founder connects there). Apply `migrations/0058_social_mastodon.sql` to the remote D1 before deploying.
  - [ ] Later: TikTok audit.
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

- [ ] **src/ in folders** ([#182](https://github.com/janwilmake/openpolsia/pull/182)): `src/` into `platform/`, `mcp/` and `capabilities/<name>/`, move-only, plus a separate commit with the review fixes of #181. Review and merge; then #166 and #144 rebase (their file map is in the PR). Next, its own PR: split `apps.ts`.
- [ ] **Wallet**: each paid company includes $50 usage a month (was $20); one wallet per account for the rest, top-ups from $10, optional auto-recharge, a monthly wallet cap per company. Review before merge (money).
- [ ] **Billing link**: `/billing` on both brands (Stripe portal or subscribe); `createCompany` and the `billing` tool give it.
- [ ] **Meta social posting** ([#181](https://github.com/janwilmake/openpolsia/pull/181), merged): its review fixes (expired link on the Page pick, revoke while a Page choice is open, media types, one wait limit per carousel, deletion wording) are in #182.
Top 5, decided 6 Dec:
- [ ] Weekly routine 100%: the routine mails the founder; nudge emails until it is set up (Jan OKs the email text before it goes out).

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

- Live: email from apps with attachments (#170), social posting with Bluesky now and LinkedIn/X once keys are set (#172), AI + PDFs/screenshots in apps (#173), booking (#171), downloads + `copyFile` (#169), wave 1 launch kit (#168), onboarding (#165), funnel per store (#161), pages per AI client (#157).
