# Become the company MCP: the Postiz path

Research of 6 December 2026. Sources are at the end; claims we could not check are marked **unverified**.

## Summary

- Postiz was a small open-source scheduler (about $14k a month in November 2025). In 2026 it went all-in on AI agents and reached about $515k MRR (Stripe-verified, 6 Dec 2026), roughly the $6M ARR its founder claims.
- What made the jump: be the tool agents use for one job, be listed in every agent store and directory, and sell the outcome (views) through real people's stories.
- Our version: be the MCP that Claude uses to run a company. One job: get a founder from idea to first sale.
- Step 1 is the MCP stores, as Postiz did: Claude's directory, ChatGPT, the official MCP Registry, Cursor and Grok, Gemini, Composio, Vercel, then the open lists. Postiz is in about 14 places. Live money moves may need a human approval step to pass Claude's and ChatGPT's review.
- Then: skills and per-agent guides so we show up inside other tools, open numbers for authority, and stories of real founders' first sales.
- Measure installs, weekly active connections, companies with a first sale, and paid companies. Not stars, not followers.

## Step 1: the MCP stores

In the post announcing $6M ARR, Nevo calls this "one of our biggest tactics": "get listed everywhere", "submit first", "show up inside other tools" ([X, 3 Dec 2026](https://x.com/wickedguro/status/2128458618349760786)). We copy that first. Nothing below has been submitted: a listing is public, and Jan decides.

Checked on 6 Dec 2026. Ranks are from [mcptop.com](https://mcptop.com/publisher/postiz.com), a third-party leaderboard of the Claude, ChatGPT and Cursor directories. Ordered by impact for us.

1. **Claude's connector directory** (and Claude Code plugins).
   - Postiz: [claude.ai/directory/postiz](https://claude.ai/directory/postiz), label "Community" (the default after an automatic scan), 8 tools, about #592 of 15,812. Also a plugin, [claude.com/plugins/postiz](https://claude.com/plugins/postiz). "Verified" can't be applied for: Anthropic picks listings for a human review. That is the "Anthropic verified connector" Nevo says he can't get.
   - Postiz lists a trimmed server here: no image or video generation, which the directory bans. The full server stays at its own URL.
   - Submit: developer portal, claude.ai/directory/manage, "Submit new", MCP connector ([docs](https://claude.com/docs/connectors/building/submission)).
   - Needs: remote HTTPS URL with OAuth (we have it), a `title` and `readOnlyHint` or `destructiveHint` on every tool (we don't yet), docs URL, privacy policy, support contact, icon, name, one-liner (200 characters), description (2,000), 1 to 5 categories, slug. For MCP Apps: 3 to 5 screenshots of at least 1000 px with their prompts. MCP Apps that embed websites work only for Verified listings.
   - Policy: the directory refuses connectors that transfer money "without human-in-the-loop safeguards". Our `stripeRequest` (now `stripeRead` and `stripeWrite`) in live mode and `sendMail` acted at once (founder's decision: full access). Options: keep full access and risk a refusal, or follow Postiz and list a directory variant where live Stripe calls become a card in `pendingApprovals`. Jan decided (6 Dec): for every client, a live Stripe write becomes a card and waits for the founder's click on a one-use confirm link (signed in, on openpolsia.com); the model can't approve it, `decideCard` only gives a fresh link (`src/stripe-approval-link.ts`). Test mode and live reads stay instant. Skills over MCP may also be looked at under the rule against changing the model's behaviour across sessions.
   - Effort: a few hours of work after the annotations; review time not fixed. Impact: the highest, because our product lives in Claude.
2. **ChatGPT's app directory.**
   - Postiz: [listed](https://chatgpt.com/plugins/plugin_asdk_app_6aaaf1a529808191a2a15fde824bb013), "Schedule social media posts", Communication, about #146 of 20,334.
   - Submit: OpenAI Platform dashboard ([docs](https://developers.openai.com/plugins/deploy/app-review)).
   - Needs: identity verification of the publisher, a public MCP URL, a reviewer account without MFA, privacy policy, test prompts with expected answers, screenshots, justified tool annotations. Bans "execution of money transfers", so the same Stripe question as Claude.
   - Effort: days to weeks of review. Impact: very high. Our two MCP Apps would need testing in ChatGPT.
3. **Official MCP Registry** ([registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io)).
   - Postiz: not listed (0 results for "postiz").
   - Feeds GitHub's MCP list and VS Code; PulseMCP says it will import from it.
   - Submit: `mcp-publisher` CLI with a `server.json` that has a `remotes` entry (streamable HTTP) ([docs](https://github.com/modelcontextprotocol/registry/tree/main/docs/modelcontextprotocol-io)). Namespace `com.openpolsia/*` by a DNS TXT record, or `io.github.janwilmake/*` by GitHub login.
   - Effort: under an hour, no review. Impact: medium alone, but it feeds others. Do it first.
4. **Cursor Marketplace, Grok and Grok Bot** (one form).
   - Postiz: [cursor.com/marketplace/postiz](https://cursor.com/marketplace/postiz) (Marketing), and [Grok Bot](https://x.ai/bot/plugin/58737848).
   - Submit: [x.ai/bot/marketplace/submit-a-plugin](https://x.ai/bot/marketplace/submit-a-plugin) covers all three; Cursor also has cursor.com/marketplace/publish.
   - Needs: `.cursor-plugin/plugin.json` and `mcp.json` in a public repo, logo, one-liner, testing notes.
   - Effort: hours; Cursor review can take weeks. Impact: high, three surfaces.
5. **Gemini.**
   - CLI extensions gallery: Postiz [listed](https://geminicli.com/extensions/?name=gitroomhqpostiz-agent). Automatic: a public repo with the `gemini-cli-extension` topic, a `gemini-extension.json` and a tagged release. Minutes.
   - Gemini Connected Apps: Postiz not in yet. Google Connected Console ([docs](https://developers.google.com/connected-apps/gpc)): a `/.well-known/google-connected-apps` file, a 512 px icon, privacy policy, OAuth 2.1 with PKCE, review. High impact, more effort.
6. **Composio.** Postiz: [composio.dev/toolkits/postiz_mcp](https://composio.dev/toolkits/postiz_mcp). Partner form with a remote MCP option ([form](https://composio.dev/partnerships/toolkit)). Low effort, medium impact.
7. **Vercel Connect.** Postiz: [vercel.com/connect/postiz](https://vercel.com/connect/postiz) ("experimental, not verified by Vercel"). "Submit a Service" in the Vercel dashboard; needs OAuth discovery and client registration, which we have. Low effort, medium impact.
8. **The open lists: mcp.so, mcpservers.org, MCP Market.**
   - Postiz: [mcp.so/server/postiz](https://mcp.so/server/postiz) (tags social-media, scheduling), [mcpservers.org](https://mcpservers.org/servers/postiz-mcp); on MCP Market only a community wrapper.
   - Submit: web forms ([mcp.so/submit](https://mcp.so/submit), [mcpservers.org/submit](https://mcpservers.org/submit), [mcpmarket.com/submit](https://mcpmarket.com/submit)), each with a remote-server option. Free, or $29 to $39 for a fast review and a badge.
   - Effort: minutes each. Impact: low, but they are what LLMs and searches find.
9. **Glama.** Postiz: only community wrappers. Indexes GitHub repos by itself; a remote server can be claimed with `/.well-known/glama.json`. The punkpeye awesome list follows Glama. About an hour, low to medium.
10. **Awesome lists** (punkpeye, wong2, appcypher awesome-mcp-servers, plus awesome-claude lists). Postiz isn't in the three MCP ones, but Nevo lists Postiz in "a lot of awesome-lists and agent repositories" because LLMs cite GitHub. A PR each. Low effort.
11. **Paused or minor:** Smithery (now part of Arcade, directory only, Postiz not listed), PulseMCP (submissions paused since Sep 2026; will import from the registry), Docker MCP catalog, LobeHub, Cline (Postiz in none).
12. **Agent platforms, later:** Rakazo (Postiz [listed](https://rakazo.com/integrations/postiz/); open form with `plugin.json` and `mcp.json`), Manus (curated, no form), Meta's Muse (business verification, three-stage review), Perplexity (partner form), Kimi, HubSpot (app with MCP component, beta). Non-MCP: Postiz has a verified n8n node and a Make app; for us only if founders ask.

**One repo for every plugin.** Postiz keeps all of the above in [gitroomhq/postiz-agent](https://github.com/gitroomhq/postiz-agent): the skill, the Claude, Cursor and Grok plugin folders, `gemini-extension.json` and an `mcp.json` pointing at the OAuth server. We do the same: one public repo with the six skills from `skills/`, the plugin manifests and `server.json`.

**How Postiz words it, to mirror.**
- Name: just "Postiz". One-liner on Claude: "the ultimate agentic social media scheduling tool"; on ChatGPT: "Schedule social media posts"; on plugins: "Social media automation CLI and MCP server for scheduling posts".
- Short, list-style descriptions ("With Postiz you can: ..."), naming the platforms and what account you need.
- Every category slot filled on Claude (Productivity, Sales and marketing, Media entertainment, Communication, Creative).
- One landing page per client (postiz.com/claude, /chatgpt, /cursor, /mcp, /agent), linked from the README.
- For us, a first draft: "OpenPolsia: the company MCP. Your Claude starts and runs a company with you: website, email, payments, domain." Categories: Productivity, Sales and marketing, Finance, Developer tools, Communication.

**Postiz's MCP dates** (GitHub commits and releases): first MCP 12 Apr 2025 (PR #698); "Postiz Agent" in v2.8.0, 20 Oct 2025; `postiz-agent` repo created 14 Feb 2026; MCP with OAuth2 in v2.20.0, 6 Mar 2026; Cursor plugin 31 Aug 2026; self-hosted MCP connector in v2.25.0, 2 Oct 2026.

## What Postiz did

Postiz is an open-source social media scheduler (AGPL-3.0, `gitroomhq/postiz-app`, 43,173 GitHub stars on 6 Dec 2026). Founder: Nevo David, before that growth at Novu, an open-source notification project.

**Timeline**

- **2022 to 2023.** Nevo works on growth at Novu ([dev.to, Oct 2022](https://dev.to/nevodavid/why-i-started-to-work-at-novu-things-that-you-dont-want-to-hear-jdn)). Writes a stream of "open-source tools you must know" posts on dev.to under the GitHub20k/Gitroom name, about how projects get GitHub stars ([dev.to list](https://dev.to/nevodavid)). Gitroom was a launch tool for open-source projects; he dropped it after about six months (per [Superframeworks](https://superframeworks.com/case-study/postiz), **unverified**).
- **March 2024.** "My new open-source repository to schedule all your content" ([dev.to, 26 Mar 2024](https://dev.to/github20k/my-new-open-source-repository-to-schedule-all-your-content-2f2a)).
- **September 2024.** v1.1.0 to v1.5.0 released within five weeks ([GitHub releases](https://github.com/gitroomhq/postiz-app/releases)). Launch article on dev.to ([3 Sep 2024](https://dev.to/nevodavid/how-i-built-my-open-source-social-media-scheduling-tool-dih)).
- **November 2024.** Product Hunt #1 of the day, week and month ([PH awards](https://www.producthunt.com/products/postiz/awards), launch 20 Nov 2024). "I am making $700 monthly" ([dev.to, 26 Nov 2024](https://dev.to/nevodavid/i-am-making-700-monthly-with-my-open-source-scheduling-tool-you-can-do-it-too-33o7)). "12k stars" ([dev.to, 29 Nov 2024](https://dev.to/nevodavid/12k-stars--2ajh)). Stars went from about 3k to 14k in roughly three months after the open-source launch, through launch weeks on Hacker News, Reddit, dev.to, Medium and Product Hunt ([Superframeworks](https://superframeworks.com/case-study/postiz)).
- **January 2025.** A run of "open source can make you money" posts, the most read with about 930 reactions ([dev.to, 1 Jan 2025](https://dev.to/nevodavid/you-can-get-your-financial-freedom-with-open-source-in-2025-41i8)).
- **April 2025.** First MCP, merged 12 Apr 2025 (PR #698), announced as "Your last MCP to schedule all your social posts" ([dev.to, 15 Apr 2025](https://dev.to/nevodavid/your-last-mcp-to-schedule-all-your-social-posts-al4)). A year before the money came.
- **May and October 2025.** Two more Product Hunt #1 days: Postiz v2 (1 May 2025) and "AI agents and MCP to schedule social posts to 20+ channels" (31 Oct 2025) ([PH awards](https://www.producthunt.com/products/postiz/awards), [hunted.space](https://hunted.space/dashboard/postiz/launches/postiz-2)).
- **Mid 2025.** Growth stalls; an n8n node and a better public API ship (per [ProductWatch](https://productwatch.io/stories/postiz-went-from-17k-to-nearly-500k-mrr-in-2026-here-is-how), **unverified**).
- **November 2025.** "My open-source company now makes $14.2k monthly as a single developer" ([dev.to, 21 Nov 2025](https://dev.to/nevodavid/i-did-it-my-open-source-company-now-makes-142k-monthly-as-a-single-developer-1179)).
- **February 2026: the turn.** OpenClaw, an open-source agent, goes viral. Oliver Henry writes on X how his OpenClaw agent "Larry" got millions of TikTok views, posting through Postiz; the article shows about 7M views, dated 12 Feb 2026 ([Postiz blog](https://postiz.com/blog/ai-agent-tiktok-views-postiz-api), [repost of the article](https://youmind.com/landing/x-viral-articles/viral-tiktok-ai-agent-guide)). Nevo: it "brought me about 700 trials a day" ([X, 1 Dec 2026](https://x.com/wickedguro/status/2127734645286707423)). An outsider's reading: weekly revenue went from $6k (week of 8 Feb) to $22k (week of 22 Feb) ([X, Michael Que, 3 Jul 2026](https://x.com/michaelque22/status/2073078109369237904), **unverified**).
- **2026.** Postiz repositions as "the agentic social media scheduler": an agent CLI (`npm install -g postiz`), a remote MCP server with OAuth (`mcp.postiz.com`), a skill (`npx skills add gitroomhq/postiz-agent`, also on ClawHub), and 22 per-agent guides: Claude Code, Claude, ChatGPT, Codex, Cursor, Gemini, OpenClaw, Hermes, Manus, Perplexity and more ([postiz.com/agent](https://postiz.com/agent)).
- **2 July 2026.** "Postiz is on $145k MRR! ... growing by $1k MRR per day" ([X](https://x.com/wickedguro/status/2072654822449586327)).
- **10 August 2026.** "Postiz just crossed $2 million in ARR", with a public Stripe proof link; goal $3M ARR by March 2027 ([X article](https://x.com/wickedguro/status/2086788813301661865)).
- **1 December 2026.** "Just hit $5M ARR. I added $2M ARR in one month" ([X article](https://x.com/wickedguro/status/2127734645286707423)).
- **3 December 2026.** "Postiz reached $6m ARR!!!!!", and the tactic: get listed everywhere ([X](https://x.com/wickedguro/status/2128458618349760786)).

**The revenue claim, checked.** TrustMRR, which reads Stripe through a key the owner gives it, showed on 6 Dec 2026: MRR $515,685, 15,137 active subscriptions, $571,796 revenue in the last 30 days, $2,326,399 all-time ([TrustMRR](https://trustmrr.com/startup/postiz)). $515,685 × 12 ≈ $6.2M. So "$6M ARR" is a run rate, and it holds. Note that all-time revenue is only $2.3M: nearly all of it came in 2026. Other figures in circulation conflict (for example $45k MRR in [Mixergy's summary of March 2026](https://mixergy.com/interviews/revenue-jumped-when-he-sold-to-ai-agents/), $960k ARR in April 2026 per ARR Club, **unverified**); we rely on Nevo's own dated posts and TrustMRR.

**Team.** Described everywhere as a bootstrapped solo founder; the company is Gitroom Limited (Hong Kong) with Gitroom LLC (Delaware) holding the platform approvals ([postiz.com/about](https://postiz.com/about)). He pays creators, reposters and agencies, so "solo" means no employees on the product, not no spend. Headcount **unverified**.

**Distribution, in his words**

1. **Open source and GitHub (2024 to 2025).** Launch weeks on HN, Reddit, dev.to, Medium and Product Hunt; years of dev.to posts about open source. Brought stars and trust, not much revenue: $700 a month after the first launches, $14k a month a year later.
2. **Pick the agent niche (2026).** "I went all-in on agents, so if you search 'what is the best social media tool for agents', Postiz comes up." Against "social media scheduler" he would compete with Buffer and Sprout Social ([X, Aug 2026](https://x.com/wickedguro/status/2086788813301661865)).
3. **Sell the outcome.** "People don't buy Postiz for scheduling. They buy it to get views on social media." The articles are about TikTok slideshows, AI UGC and AI video; Postiz appears only at the end ([X, Dec 2026](https://x.com/wickedguro/status/2127734645286707423)).
4. **Real creators write X articles, timed to AI trends.** "Same article, new trend": the same use case with the newest agent's name, written before the launch day. Creators get a lifetime deal, a tool collaboration or distribution for their own app.
5. **Paid reposts.** 20 to 30 quote reposts per article at $60 to $350 each, with the paid-partnership tag, so each article gets at least about 100k views. He can't attribute it directly; he compares trial counts in push weeks with normal weeks.
6. **Authority.** He posts MRR almost daily, with TrustMRR and a Stripe proof link, "so people believe everything I say".
7. **AEO, not SEO.** He found classic SEO brought traffic but not revenue. Instead: real answers on Reddit, LinkedIn and X articles, and listing Postiz in GitHub awesome-lists and agent repos, because LLMs cite those. Skills turn each creator article into an SEO blog post and into Shorts with a "comment BOT" lead magnet.
8. **Get listed everywhere, submit first, show up inside other tools** ([X, 3 Dec 2026](https://x.com/wickedguro/status/2128458618349760786)). Big: ChatGPT, Claude, Grok, Perplexity, Meta's Muse. Smaller: Composio, Manus, Canva, Vercel and others. Not in yet: the "Anthropic verified connector", HubSpot Agents, Kimi. He tracks rank on [mcptop.com](http://mcptop.com).
9. **Affiliates.** 30% recurring commission through Dub (per [a third-party listing](https://thatmarketingbuddy.com/affiliate-programs/postiz), **unverified**).

How much came from the agent move: almost all of it. $14.2k a month in November 2025, about $17k MRR in January 2026 (per ProductWatch, **unverified**), $145k in July, $515k in December. Nevo on Mixergy: "My revenue just exploded once I started sending to agents" ([Mixergy, Mar 2026](https://mixergy.com/interviews/revenue-jumped-when-he-sold-to-ai-agents/)).

**Business model**

- Self-hosting is free (AGPL-3.0). The cloud is the business; it gets new agent features first, and a self-hoster needs their own app approvals from Facebook, Instagram or YouTube (Postiz sells help with that as a paid service) ([pricing](https://postiz.com/pricing)).
- Cloud plans, 6 Dec 2026: Standard $29, Team $39, Pro $49, Ultimate $99 a month (about 20% less yearly), by number of channels (5 to 100) plus AI image and video quotas. 7-day trial. "Every plan includes the MCP server, CLI and API." They charge for channels and AI media, never for agent access.

## What carries over, and what doesn't

**Carries over**

- **Own an agent niche.** "The company MCP" or "the MCP to start and run a business" is a query with few answers yet. Every piece of content says the same few words.
- **Be in every store.** Our product only exists inside agents, so the stores are our shop window, not a side channel.
- **Sell the outcome.** Not hosting, email and Stripe; "a company with its first sale". That's already principle 6 (results, not output).
- **Authority from open numbers.** POSITIONING already promises open numbers. Posting them regularly, with a Stripe-verified page, is Nevo's main trust move.
- **Skills and per-agent guides.** Postiz's skill plus 22 guides; we have six skills over MCP already.
- **Several launches, each with a new angle.** Postiz had at least three Product Hunt #1 days: open source, v2, agents and MCP.

**Doesn't carry over (or not yet)**

- **Our outcome is slower and rarer.** A TikTok slideshow gets views in a day; a first sale takes weeks. We have fewer stories to tell, and they must be true.
- **Income claims are dangerous.** "Make money" stories attract grifters and consumer-protection rules. We show real companies with receipts, never promises.
- **Self-hosting isn't our product.** Postiz self-hosted still schedules posts. A self-hosted OpenPolsia lacks the one-account layer (payments platform, sending reputation, domains). Open source is for trust and builders, not a free tier.
- **Usage frequency.** Agents post to social media every day; a company MCP is used in bursts. Stores that rank by usage will rank us lower.
- **Nevo's head start.** Years of dev.to audience and open-source growth work at Novu. We start with 59 stars.
- **Paid reposts cost money.** 20 to 30 reposts at $60 to $350 is $1,200 to $10,500 per article. Only worth it once there's a story that converts.
- **Lucky timing.** The OpenClaw article was unpaid and unplanned. What he controlled was being ready: a working API, CLI and skill when the wave came.

## The plan for us

What we have today: a remote MCP server at `https://openpolsia.com/mcp` with OAuth and dynamic client registration (`src/mcp-oauth.ts`), about 50 tools, two MCP Apps (`overview`, `pendingApprovals` in `src/mcp-apps/`), six skills over MCP (`skills/`), event triggers into Claude routines (`src/routine-triggers.ts`), an AGPL repo with 59 stars, a landing page (`public/mcp.html`), terms and privacy pages, and a star counter (`src/github-stars.ts`).

### Next 3 months: be findable everywhere

1. **The stores** (Step 1 above). Choose the name first (see Names): listings are hard to rename. Then the official registry and Claude's directory in the first two weeks, and the rest after. Each listing gets its own URL (`/mcp?ref=<store>`), logged when a connection is made, so we see which store brings installs.
2. **Store-ready server.** Every tool gets a title and `readOnlyHint` / `destructiveHint` annotations (today only the MCP App tools in `src/mcp-apps.ts` have them; `mcpToolList` in `src/mcp-tools.ts` sends none); a short public "Using OpenPolsia from Claude" page with examples; a support email; a demo company for reviewers.
3. **Skills outside the MCP.** Publish the six skills as a repo that `npx skills add janwilmake/openpolsia` installs, and as a Claude Code plugin (MCP plus skills in one install). That also fixes the known gap that Claude chat doesn't get skills from connectors.
4. **Per-agent guides.** `openpolsia.com/agent/<client>` for Claude, Claude Code, the Code tab in the Claude app, ChatGPT, Cursor, Codex and Gemini: how to add it, the first prompt, what works there (MCP Apps, skills) and what doesn't. Short pages, one per client, because people search by their agent's name.
5. **The niche words.** README, landing, store listings and every post use the same line: "The company MCP: your Claude starts and runs a company with you." Track whether Claude, ChatGPT and Perplexity name us for "MCP to start a business" (ask monthly, write the answer down).
6. **Open numbers, page one.** `openpolsia.com/numbers`: companies, companies with a first sale, total revenue through the platform, our fee, AI cost. Monthly. Connect TrustMRR for our own revenue once there is some.
7. **The move launch.** When the MCP-only move ships: Show HN ("Open-source MCP that lets Claude run a company"), a dev.to and X article, r/ClaudeAI and r/mcp. Product Hunt once the Claude directory listing is live, so the PH crowd can install in one click.

### Months 3 to 6: show up inside other tools, and tell true stories

1. **The second ring of stores**: Gemini Connected Apps, Manus, Perplexity, Muse, Rakazo, Docker's MCP catalog, LobeHub, Cline, plus n8n and Make if founders ask. Check rank on mcptop.com monthly.
2. **First-sale stories.** Each founder who gets a first sale gets an offer: a free year in exchange for a write-up with screenshots (site, Stripe payout, the chat). Same shape as Postiz's: the outcome in the title, every step shown, OpenPolsia in the last section.
3. **Ride model launches.** Keep one evergreen article ready ("I let Claude start a company for 7 days: here's what it made") and re-run it with the new model's name on launch day. Prepare before the launch, as Nevo does.
4. **AEO.** Real answers on Reddit (r/ClaudeAI, r/SideProject, r/Entrepreneur, r/mcp) where people ask how to start a business with Claude. PRs to awesome-claude, awesome-mcp-servers and awesome-claude-skills lists.
5. **Templates and examples.** An `examples/` folder and matching `start-my-business` variants: newsletter, waitlist SaaS, paid booking, digital download, local service. Each one is a public demo company with a live site, so a store listing can link a working result.
6. **Affiliates.** A share of the subscription for 12 months for people who bring paying companies (Postiz: 30% recurring). Start with the first-sale founders and creators.
7. **Paid reposts, carefully.** Only for an article that already converts organically. Disclosed as paid, always.

### Months 6 to 12: be the default

1. **Claude's directory listing, ChatGPT app and the top stores done**, with the overview and approvals MCP Apps working in both Claude and ChatGPT.
2. **Agencies and studios.** People who start companies for clients or run several of their own. Per-company pricing fits them; add what they need: many companies on one bill, handing a company over to its owner, an agency page. White-label only if they ask.
3. **Integrations the community builds.** "Connections to the real world" from the roadmap as small, documented modules others can add (AGPL).
4. **A second and third Product Hunt launch**, each with a new angle: event triggers into Claude routines; the first 100 companies with a sale.
5. **Open numbers, every month**, including what didn't work.

### Pricing

Postiz charges $29 to $99 and includes agent access in every plan, with a 7-day trial. We charge per company (free, or US$20 a month; was $50 until 6 Dec 2026) plus a fee on revenue (a flat 10%; was 20% to 5% by tier). Keep the shape: the fee ties our income to the founder's result, which is our whole pitch. Two things to test: a trial of the paid plan instead of a free tier with limits, and a lower first month, because a store visitor decides in minutes. Never charge for MCP access itself.

### Metrics to watch

- **Installs**: new MCP connections a week, by `?ref=` store.
- **Activation**: connections that create a company and deploy a site in the first session.
- **Weekly active companies**: at least one tool call that week.
- **Results**: companies with a first sign-up, and with a first sale (the roadmap's own steering metric).
- **Revenue**: paid companies, MRR, platform fee, churn.
- **Visibility**: rank on mcptop.com and in each store; whether LLMs name us for the niche query.
- Stars and followers only as a side signal.

## Risks

- **Directory review.** Postiz itself is not yet an "Anthropic verified connector". Tools that send email and move live money will get a close look. Have clear annotations, limits and a demo ready.
- **One platform.** Most users come through Claude. A policy change at Anthropic or OpenAI can cut the funnel. Being in many stores is also the hedge.
- **Abuse from store traffic.** More sign-ups means more spam companies, which hurts sending reputation and Stripe standing for everyone. Scale the abuse checks before the big listings.
- **Income claims.** Stories must be real and show receipts. No promises of earnings.
- **Competition.** Polsia, ZenBusiness's AI co-founder, Runable and others sell "AI runs your business". Our edge is ownership, open code and living inside the founder's own Claude.
- **The name.** "OpenPolsia" defines us by another product. See below.
- **Paid promotion rules.** Paid reposts must carry the paid-partnership label.

## Names

"OpenPolsia" names us after another product. Postiz's name says nothing about MCP either; the category goes in the tagline ("the agentic social media scheduler"). So: a short name, plus "the company MCP" as the line under it.

Checked on 6 Dec 2026 with `dig +short NS`, `whois` (.com, .ai, .so) and Google's RDAP (.dev). Nothing was registered or bought. "Looks free" means no registration record; a registrar can still say no (premium or reserved names). "For sale" means parked at a domain marketplace (Afternic, Sedo). Trademark notes come from one quick web search each, not a legal search.

| Name | Why | Domain status |
|---|---|---|
| **Incbox** | "A company in a box": the whole stack, set up, inside Claude. | .com taken (since 1999). incbox.ai, .dev, .so look free. No clash found. |
| **Ownco** | "Own company": matches our promise that you own the repo, domain and Stripe account. | .com taken (held through MarkMonitor, a brand-protection registrar: likely someone's brand). ownco.ai, .dev, .so look free. A pending US mark "OWNERCO" (M&A consulting) is close. |
| **Firmkit** | A kit for a firm: plain, says what it is. | .com taken (since 2010, no name servers). firmkit.ai, .dev, .so look free. No clash found. |
| **Companiz** | Postiz-style name; "company" with the same ending. | .com taken. companiz.ai, .dev, .so look free. Too close to copying Postiz? |
| **Cofirm** | Your co-founder and your firm in one word. | .com for sale (Afternic). cofirm.ai, .dev, .so look free. Reads like "confirm". |
| **Smallfirm** | Honest about who it's for: small, owner-run companies. | .com for sale (Afternic). smallfirm.ai, .dev, .so look free. "Small" may limit the story. |
| **Runmyco** | Says the job: run my company. | .com taken (2025). runmyco.ai, .dev, .so look free. Hard to say aloud. |
| **FounderMCP** | Names the user and the category. | .com taken (May 2026) and .dev taken. foundermcp.ai, .so look free. Generic; hard to protect. |
| **Company MCP** | Owns the exact niche phrase for search and AEO. | companymcp.com is a live product ("CompanyMCP", a knowledge-graph MCP), .ai taken. .dev, .so look free. Clash: use the phrase as our tagline, not our name. |
| **OpenFirm** | Keeps "open" (open code, open numbers) and drops Polsia. | .com, .ai, .dev taken. openfirm.so looks free. |
| **Proprietor** | The word for someone who owns a business. | .com parked (Sedo), .ai taken. proprietor.dev, .so look free. Long. |
| **Clearing** (clearinghq) | Our landing page's forest of tools; we are the clearing. | clearing.* not checked (surely taken); clearinghq.com for sale (Afternic); clearinghq.ai, .dev, .so look free. "Clearing house" is a finance term. |
| **Shingle** | "Hang out your shingle" means open your own business. | .com, .ai, .dev taken. shingle.so looks free. Idiom unknown outside the US. |
| **Opco** | "Operating company", what each of your companies is. | .com, .ai, .dev taken. opco.so looks free. Clash: OPCO is a French public skills body. |
| **Incmcp** | The only .com that looks free in this list. | incmcp.com, .ai, .dev, .so all look free. Clash risk with Inc. magazine; reads as a code. |

**Top 3**

1. **Incbox** (incbox.ai). Says the whole product in one word, "a company in a box", and works with the tagline "the company MCP". Three of four domains look free and no clash showed up. The .com is old and held; ask its price before deciding.
2. **Ownco** (ownco.ai). The strongest fit with our positioning (you own everything). Risk: the .com sits with a brand-protection registrar, so check trademarks properly first.
3. **Firmkit** (firmkit.ai). Plain and clear, three domains look free, no clash found. Less memorable than the first two.

Whatever we choose, choose it before Step 1. Store listings, the registry namespace and the Claude directory entry are hard to rename later.

## Sources

Primary (Nevo David, Postiz, GitHub, Stripe-verified data):

- Nevo David on X, "Postiz reached $6m ARR", 3 Dec 2026: https://x.com/wickedguro/status/2128458618349760786
- Nevo David, X article "Postiz just hit $5M ARR, here is the content machine behind it", 1 Dec 2026: https://x.com/wickedguro/status/2127734645286707423
- Nevo David, X article "Postiz crossed $2M ARR while everybody says SaaS is dead", 10 Aug 2026: https://x.com/wickedguro/status/2086788813301661865
- Nevo David on X, "Postiz is on $145k MRR", 2 Jul 2026: https://x.com/wickedguro/status/2072654822449586327
- TrustMRR, Postiz (Stripe-verified), read 6 Dec 2026: https://trustmrr.com/startup/postiz
- Nevo David on dev.to (all posts with dates): https://dev.to/nevodavid
  - "Your last MCP to schedule all your social posts", 15 Apr 2025: https://dev.to/nevodavid/your-last-mcp-to-schedule-all-your-social-posts-al4
  - "My open-source company now makes $14.2k monthly", 21 Nov 2025: https://dev.to/nevodavid/i-did-it-my-open-source-company-now-makes-142k-monthly-as-a-single-developer-1179
  - "I am making $700 monthly", 26 Nov 2024: https://dev.to/nevodavid/i-am-making-700-monthly-with-my-open-source-scheduling-tool-you-can-do-it-too-33o7
- GitHub, gitroomhq/postiz-app (stars, licence, releases): https://github.com/gitroomhq/postiz-app
- Postiz agent page (MCP URL, skill, CLI, per-agent guides): https://postiz.com/agent
- Postiz pricing: https://postiz.com/pricing
- Postiz about: https://postiz.com/about
- Postiz blog, the OpenClaw "Larry" story: https://postiz.com/blog/ai-agent-tiktok-views-postiz-api
- Product Hunt awards for Postiz: https://www.producthunt.com/products/postiz/awards

Stores (checked 6 Dec 2026):

- mcptop.com, Postiz's ranks: https://mcptop.com/publisher/postiz.com
- Claude directory submission guide: https://claude.com/docs/connectors/building/submission
- Postiz in Claude's directory: https://claude.ai/directory/postiz
- ChatGPT app review: https://developers.openai.com/plugins/deploy/app-review
- Official MCP Registry docs: https://github.com/modelcontextprotocol/registry/tree/main/docs/modelcontextprotocol-io
- Grok, Grok Bot and Cursor plugin form: https://x.ai/bot/marketplace/submit-a-plugin
- Google Connected Apps: https://developers.google.com/connected-apps/gpc
- Composio partner form: https://composio.dev/partnerships/toolkit
- Postiz agent repo (all plugin manifests): https://github.com/gitroomhq/postiz-agent

Secondary (used for context; numbers marked unverified in the text):

- Mixergy interview "Revenue jumped when he sold to AI agents", Mar 2026: https://mixergy.com/interviews/revenue-jumped-when-he-sold-to-ai-agents/
- Superframeworks case study, Jul 2026: https://superframeworks.com/case-study/postiz
- ProductWatch, "Postiz went from $17K to nearly $500K MRR in 2026", Dec 2026: https://productwatch.io/stories/postiz-went-from-17k-to-nearly-500k-mrr-in-2026-here-is-how
- Michael Que on X about the February 2026 jump, 3 Jul 2026: https://x.com/michaelque22/status/2073078109369237904
- Indie Hackers, "Growing an open-source product to $1.3M ARR in two years" (could not be read; blocked): https://www.indiehackers.com/post/tech/growing-an-open-source-product-to-1-3m-arr-in-two-years-hbMiXIoZsueV9D3L58DP
- hunted.space, Postiz launches: https://hunted.space/dashboard/postiz/launches/postiz-2
- Repost of Oliver Henry's OpenClaw article: https://youmind.com/landing/x-viral-articles/viral-tiktok-ai-agent-guide
- Affiliate terms (third party): https://thatmarketingbuddy.com/affiliate-programs/postiz
