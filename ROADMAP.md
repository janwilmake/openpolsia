# Roadmap

OpenPolsia / Firmkit is an MCP server. The founder's own agent (Claude, ChatGPT, Cursor…) connects to it and starts and runs a company with them; there is no dashboard and no company AI of our own ([research/mcp-only.md](research/mcp-only.md)). One worker, two brands: OpenPolsia / Firmkit (openpolsia.com, openpolsia.app) and Firmkit (firmkit.cc, firmkit.cloud), the name in the stores ([research/rename-firmkit.md](research/rename-firmkit.md)).

Founders get stuck at three walls: **getting traffic, getting paid, and delivering something.** Everything below gets them past those walls with about 15 minutes of their own time a day, checked against the [guiding principles](README.md#guiding-principles). Strategy: [research/company-mcp-strategy.md](research/company-mcp-strategy.md). What waits on whom: [TODO.md](TODO.md).

## What we steer by

Per store and source (`?ref=`), the share of new connections that reach:

- a live site,
- a sign-up,
- a sale,
- and week-2 retention (still active in their second week).

Then paid companies, MRR and the platform fee. Stars and followers only as a side signal.

## Milestones

North star: **weekly active founders (WAF)**, founders who made at least one doing tool call that week (deploy, send, post, payment, write; not only reads). Not counted: us, eval accounts and unclaimed trial placeholders. Counted in /admin/metrics and the daily report (`src/platform/retention.ts`). (Jan, 6 Dec 2026.)

| By | Goal |
|---|---|
| 31 Dec 2026 | 10 WAF, two weeks running |
| January 2027 | 10 paying companies; the first founder other than Jan with live sales through us |
| Q1 2027 | 50 WAF, 30 paying companies, about $1k MRR, at least 30% week-4 retention |

## Now

### Top priority: paid ads, first-party (decided 7 Dec 2026)

The founder's AI creates and runs paid ads without the founder ever signing up at an ad network: Firmkit runs them on its own ad accounts, in a BV, as a reseller of an "ad management service", paid in advance from the founder's wallet, each campaign approved on a card, with caps and a kill switch. Jan's thesis: fast traffic is a major driver of Polsia's growth (traffic → first sales → retention), and we earn a fee on the spend (proposal: 10%). Research: [research/ads.md](research/ads.md); Jan's steps: [TODO.md](TODO.md) ("ADS").

- **Before launch (Jan):** the BV, every ad account in its name; the accountant on VAT; terms (founder = advertiser, banned categories incl. political ads); the networks' approvals.
- **Phase 1 (Claude), network-agnostic core:** advertiser profile per founder company (legal name, country, registration or ID documents in a documents section of the company identity record built for domain purchases, sanctions check); ads wallet rules (cleared funds only, holds, caps, refunds of unused balance); the campaign card (budget, dates, creatives, targeting; banned-category and political check; withdrawal waiver for consumers); an adapter interface per network; spend sync and a monthly report with the network's cost and our fee apart; a kill switch per account and for the platform; DSA fields on every ad.
- **Phase 2, adapters in the order approvals come in:** only networks that scale programmatically to thousands of founders on our accounts (no step only we can do by hand; [research/ads.md](research/ads.md), "Scale to thousands"). TikTok as the first pilot if its access comes fastest, Snapchat second, then Meta 2-tier, Microsoft, Google. Dropped: Reddit, LinkedIn, X, Pinterest. Later: Paved.

Then, in this order (decided 6 Dec 2026).

### 1. Funnel per store and source (in progress)

Connection → company → live site → sign-up → sale → week-2 active, per store (`?ref=` on every listing, stored with the connection) and per sign-up source (`signup_source`, PR #137). One funnel from them, so we push the stores and first steps that work.

### 2. The first 5 minutes (in progress)

- **Onboarding in the OAuth flow**, Polsia-style: a new company or grow an existing one; an idea or "surprise me".
- **start-my-business**: one sentence to a live site with a sign-up form that saves sign-ups, in the first session.

### 3. The weekly routine, for 100% of companies (in progress)

- A Claude scheduled task runs the **weekly-review** skill and mails the founder: results, what changed, 1 to 3 actions of 15 minutes.
- Until it's set up, nudge emails ask the founder to set it up (**setup-routines**).
- Event triggers (`setRoutineTrigger`) start the founder's routine on a new email, sign-up, payment or error. Still to test with a real routine.

### 4. First sale in one prompt

- **Payments (done):** Stripe Connect Express, a Stripe account per company, a Stripe-identical API (`stripe.openpolsia.com/v1`, `env.STRIPE_KEY` in apps), test mode in previews. Live writes wait for the founder's click on a one-use confirm link (`src/stripe-approval-link.ts`). Fee on sales: 10% of each payment, at least €0.30, Stripe's fees included (`src/capabilities/payments/fee.ts`, Jan 6 Dec 2026); the earlier monthly brackets stay only for December 2026 and the 30-day notice month after the change (`stripe-fee-rebates.ts`). Big volume: a per-company rate by agreement.
- **Email from apps (plan in progress: `research/email-from-apps.md`):** a confirmation to every sign-up, order confirmations, password resets, a "launch to your list" email at about 20 sign-ups. From the company's address, with limits and unsubscribe.

### 5. Tool waves, first-party first

Order and status per tool: `research/tools-roi.md` (waves 1 to 9 done). Platform or recipe ([README](README.md#platform-or-recipe)): we build a tool into the platform only when it needs our account, puts something shared at risk, moves money or speaks for the founder in public, or needs infrastructure an app can't run. Everything else is a recipe (a skill, a template and an eval) that the founder's AI builds into their app. First-party first: we build it, or we hold the account with an identity per company under it, so one bad company can't get everyone banned. OAuth to the founder's social accounts, for posting, is fine. Tools that need the founder to sign up elsewhere stay candidates, at a lower priority, because every extra sign-up adds friction.

Candidates, from the research of 30 Nov ([company-credits.md](research/company-credits.md), [hiring-humans.md](research/hiring-humans.md)):

| Wall | Candidates |
|---|---|
| Traffic | Index gate (company sites noindex until real content and the founder's "go public"; `ugc` links; an alert on page floods). Sitemap, robots.txt, canonicals, IndexNow, schema.org. Search Console for openpolsia.com, fed to the **grow** skill. Posting to the founder's social accounts (first-party: LinkedIn profile and company page, X, Bluesky, Mastodon, TikTok, Threads, Instagram and Facebook Pages connected once per company, approve-to-post cards, `?ref=` per network; Bluesky and Mastodon work now, the others wait for their apps). Newsletter, review requests |
| Getting paid | Booking page with paid bookings (invites from the company address, busy times from a secret iCal link). VAT through Stripe Tax and a quarterly OSS report. Domains through Cloudflare's Registrar API. Company credits (a balance the founder tops up; unlocks every paid item; first part built: the usage wallet for apps' use above the included $10, `src/wallet.ts`) |
| Delivering | Digital delivery (signed download links, licence keys, the EU withdrawal-waiver checkbox). Products the founder's agent makes after a payment (a plan, report or template; approved, then emailed). A video room per booking (RealtimeKit, with a transcript). An inbound "talk to us" voice button that says it's an AI. Phone numbers per company (Twilio sub-accounts). Print-on-demand (Printful, Gelato). Bookkeeping pack from Stripe data. Hire a human (Tendem, Prolific, Freelancer.com; paid from credits) |

Decided 6 Dec 2026, from the Polsia comparison ([research/polsia-comparison.md](research/polsia-comparison.md)):

- **Cold outreach (yes):** a recipe on the platform's caps. The founder's own AI finds prospects and writes each email personally; at most 20 a day per company, an opt-out line, replies to the company inbox. Built in #218: the platform finds first contacts itself and enforces the caps.
- **Google Business Profile API:** apply for access now, build later (reviews, posts, insights into the weekly actions).
- **Posts:** every post approved, no autopilot or standing approval; a scheduled week can be approved in one sitting.
- **No media generation for now** (store review risk and cost). **Ads**: first-party on our own ad accounts, now the top priority (7 Dec, above). **Domain sales** through Cloudflare Registrar: in progress.

Lower priority, because the founder needs an account elsewhere: WhatsApp (Meta sign-in), accounting and shipping tools, Product Hunt, G2, Trustpilot and marketplaces (the agent drafts, the founder submits).

**Gaps, said early (7 Dec 2026):** the founder's AI lives in an MCP client, so it can add another vendor's MCP server next to ours for what we don't cover. `businessFit` says per business type what we cover, the gaps (platform, recipe or elsewhere) and the official companion server for each (from `research/business-types.md`; the public list: `/works-with`); `/admin/metrics` "Gaps founders hit" counts which gaps founders actually run into, which steers the order of the waves.

Slow approvals to start before building: the ad networks' (TikTok's ad-account limit, Snapchat's Public Profile allowlist, Meta Business Verification and 2-tier access with a credit line, Microsoft's Aggregator role, a Google MCC building spend history; `research/ads.md`), Google Business Profile API access (applying 6 Dec 2026), Twilio ISV profile, the Cloudflare Registrar agreement, Stripe Issuing for credits, Toloka, Freelancer.com and Prolific, Dutch fintech counsel and a tax advisor on credits.

Rules for every tool: integrate officially, once per service; powers grow with proven behaviour and revenue (limits for new companies, a switch per company); spending goes through credits with budgets and approval cards; the AI says it's an AI on calls, in chats and in briefs to humans; no calls or marketing messages without consent.

## Business types

Could a business run entirely through Firmkit? Per type, the gaps and a companion MCP server or tool to use meanwhile: [research/business-types.md](research/business-types.md) (7 Dec 2026). Target first: coaches, consultants and freelancers; digital products and creators; indie SaaS and AI products; then web design and AI agencies once the agency pack is in. Gaps that recur, ranked by types unlocked against effort (P platform, R recipe):

| # | Gap | Kind | Types | Effort | Status |
|---|---|---|---|---|---|
| 1 | Customer login (Google login and email links) and a client portal | R + P | 14 | S | Portal: batch D (#231); Google login and email links: #230, in review |
| 2 | CMS: content edited without AI | R | 7 | S | Batch D (#231) |
| 3 | Proposals and simple e-signatures | R | 8 | S | Batch D (#231) |
| 4 | Agency pack: handover, white label (agency pricing later) | P | 7 | M | Handover built (multiplayer step 1); live payments and bought domains in the client's name from day 1, so they move with the handover (8 Dec 2026, in review); the handover recipe next |
| 5 | Team seats and roles | P | 10 | M | Built (multiplayer step 1, in review); attribution and approval limits next |
| 6 | VAT (Stripe Tax, OSS) | P | 6 | S | Queued |
| 7 | Paid ads, first-party | P | 8 | L | Top priority |
| 8 | Instagram, Facebook, TikTok, YouTube, Pinterest | P | 9 | Approvals | Waiting on reviews |
| 9 | Google Business Profile | P | 6 | M | Access applied |
| 10 | SMS and WhatsApp reminders | P / X | 6 | L | Not now |
| 11 | Shop: stock, returns, shipping options | R | 5 | S | Batch B |
| 12 | Templates: tickets, classes, stays, donations, courses | R | 9 | S each | New |
| 13 | Email sequences, list import | P | 5 | M | New |
| 14 | Video hosting and rooms | P | 6 | M | App platform |
| 15 | Rank tracking, Search Console | P | 3 | M | New |
| 16 | In-person payments | P | 4 | M | Not built |
| 17 | Marketplace payouts | P | 2 | L | Not built |

Next, after ads (Jan agreed 7 Dec 2026): multiplayer v1 with ownership transfer (also the agency handover), Google login for apps, VAT, newsletter sequences; recipe batch D (CMS, review links, proposals with click-to-sign, client report, customer portal: the client-work skill, #231). No agency plan or volume price for now: pricing stays simple until there are paying customers to learn from.

## Distribution

Plan and numbers: [research/distribution-plan.md](research/distribution-plan.md). One line everywhere: "The company MCP: your AI starts and runs a company with you."

- **Done:** official MCP Registry (`cc.firmkit/firmkit`), Glama, plugin repo `firmkit-ai/firmkit-agent`, about 30 stores and lists submitted, `?ref=<store>` on every listing.
- **Now:** pages per AI client (`/claude`, `/chatgpt`, `/cursor`…), `/vs/polsia` and `/vs/diy`, skills listings, the second ring of stores, the ChatGPT submission.
- **Monthly:** installs per store, mcptop rank, whether Claude, ChatGPT and Perplexity name us.
- **After more tools:** demo companies, short videos, Show HN, Reddit, Product Hunt.
- **The rename switch** to Firmkit on firmkit.cc: when the stores are ready, when sign-up data shows the Polsia search share, or 15 Jan 2027, whichever comes first.

## Done

- **MCP only (6 Dec 2026):** about 60 tools with titles and annotations; the **overview**, **pendingApprovals** and **uploadFiles** MCP apps; six skills over MCP (start-my-business, weekly-review, grow, answer-email, launch, setup-routines); a company per session; secrets by one-time link; event triggers to Claude routines. The company AI and the dashboard are deleted.
- **Two brands** on one worker (`src/brand.ts`); ChatGPT connections get no Stripe or billing tools.
- **Website and apps** on their own addresses and the founder's domain: deploy, test, promote, roll back.
- **Analytics for every app** without cookies: sources, pages, forms, AI crawlers, errors.
- **Sign-up forms** that save to the app's own database.
- **Payments** (see Now, 4).
- **Admin API for human advisors** (passkey, every call logged) and `/admin/metrics` with a daily report: revenue against cost, the funnel.
- **Terms and privacy** for the MCP-only product.

## App platform

Founders' apps should do what a developer can do on Cloudflare, without anyone creating a Cloudflare account. The runtime is done: apps served at the edge through the Worker Loader (1 Dec 2026); every object an app uses is its own Durable Object (`AppHost`); metering per company per month, a monthly budget that stops apps ($50 included per paid company, then the founder's prepaid usage wallet up to a cap per company), and higher limits for paid companies, checked against Cloudflare's own numbers.

Apps have: code at the edge, Durable Objects with SQLite, R2 storage (`env.FILES`), secrets, payments (`env.STRIPE_KEY`), AI models (`env.AI`, Workers AI: text, embeddings, speech to text, image understanding; text to speech behind a flag) and PDFs and screenshots (`env.BROWSER`: Browser Rendering), both billed against the budget, crons, custom domains. Still missing, in this order:

| # | Missing | What it blocks today | How |
|---|---|---|---|
| 1 | **Email from apps** | Sign-up confirmations, password resets, order confirmations, an app's own newsletter | Now, 4 |
| 2 | **AI for apps**: Workers AI done (`env.AI`: text, embeddings, speech to text, vision; text to speech behind `AI_TTS`); frontier models through AI Gateway ready behind `AI_GATEWAY_ID`; Vectorize still missing | Large document sets (past a few thousand passages in SQLite) | An index per app, or a namespace per app in one index |
| 3 | **Queues and Workflows** | Reliable background jobs with retries, processes that run for days | Partly possible with crons and alarms, but clumsy |
| 4 | **Browser Rendering**: done for PDFs and screenshots (`env.BROWSER`, `screenshotPage`); page content and scraping still missing | Reading sites that need JavaScript | Quick actions /content and /markdown, billed against the budget |
| 5 | **Apps calling each other** | Direct calls between a company's apps; now only via public https | A binding per app, scoped to the company |
| 6 | **KV and the Cache API** | Content that must load fast worldwide | Cache API or KV per app |
| 7 | **Turnstile** | Bot protection on forms | Keys per app from our account |
| 8 | **Analytics Engine** | Custom metrics and charts inside an app | A dataset per company |
| 9 | **Email Routing per app** | An app with its own inbox, such as a support desk | Builds on the company's inbound mail |
| 10 | **Outgoing TCP and Hyperdrive** | Connecting to an existing Postgres or MySQL database | Through the outgoing gateway, with limits |
| 11 | **Realtime** (video and audio) | Video calls, voice rooms, the video room per booking | Ours, billed per minute against the budget |
| 12 | **Containers** | Python, ffmpeg, ImageMagick, LibreOffice | Paid companies only, behind the budget |
| 13 | **EU data residency** | European B2B customers who require it | Durable Objects and R2 pinned to the EU per app |
| 14 | **"Sign in with Google" for apps**: in review (PR), with email sign-in links | Logins for an app's users without the founder's own OAuth app | A login broker on our Google client: `"auth": {"google": true}`, a signed single-use token per app, `handleAuth` and `getUser` in the helper |
| 15 | **Document processing** | Reading PDF and DOCX (CVs, invoices, contracts) | A service for apps; DOCX to PDF may need Containers |

**Test for B2B SaaS:** the founder's agent builds "a simple recruitment CRM for a small agency, with a LinkedIn integration and CV upload" end to end.

## Developer workflow

The loop OpenPolsia / Firmkit itself is built with (a PR, an independent review, fixes, merge, deploy, test scenarios), for every company, for the founder's agent and human engineers alike. Today: preview and live per app, preview-first data scripts with undo points, and a Git repo per company that mirrors the documents (commits through the MCP, read-only clone links).

1. **Git as the source of truth**, for apps that want it: a push to a branch updates the documents.
2. **A preview per branch**, with its own Durable Objects, from seed data or scrubbed live data.
3. **Checks declared in the repo** (`openpolsia.json`), run on every push against the branch preview: URLs that must answer 200, unit tests through the Worker Loader, test scenarios in plain English.
4. **PRs as cards** in pendingApprovals: preview link, diff summary, checks, an independent review in a fresh context.
5. **Merge to main is live**, after the checks, with one-click rollback.
6. **Issues, built in**, on the repos host next to the code; customers' bug reports and the founder's requests become issues the agent picks up.
7. **GitHub sync** (optional), both ways, for teams that want it.

Steps 1 to 5 about a week, issues a few days, the GitHub sync a separate medium step.

## Multiplayer: the whole company in OpenPolsia

A company is rarely one person. Founders, co-founders, freelancers, customers and AI agents work in one place, with all team communication inside OpenPolsia, so the AI can take part in everything it is invited to. Research, design and sources: [research/multiplayer-and-team.md](research/multiplayer-and-team.md).

Principles: one product (you can start alone; multiplayer is there from day one); every action is attributed to a person or an agent and logged; approvals go to whoever holds the permission (money: owners and admins only); agents never get more rights than whoever created them, and an owner approves each new agent; the AI reads only where it is invited (never DMs between people); it never scores or ranks people (keeps us out of the AI Act's high-risk category).

| # | Step | Effort | Impact |
|---|---|---|---|
| 1 | **Members, roles, invitations** (built 7 Dec 2026, in review: owner, admin, member in our own tables, not the organization plugin; one permission check, `members.ts`; invites by email; ownership transfer; free seats, up to 10. Rules: [research/multiplayer-and-team.md](research/multiplayer-and-team.md) §2) | M | 5 |
| 2 | **Attribution and audit** (authors on chat, assignees on tasks, who may decide each card, an Activity log; prompts say who is talking) | S–M | 5 |
| 3 | **Approval permissions** (money cards for owners and admins with limits; email from any member, with that member's rights; untrusted text lowers a run's rights) | S | 4 |
| 4 | **Team chat** (Slack-like channels, threads, DMs on Durable Objects with WebSockets; the AI as a member; cards in chat; search; files; email digest) | M | 5 |
| 5 | **Guests and freelancers** (a scoped role) and invitations proposed by agents as cards | S | 4 |
| 6 | **Agent identities** (service accounts with a scope within their creator's, approved by an owner card, company keys, revocation) | M | 4 |
| 7 | **Email per person and shared inboxes** (`name@` and `support@` on the company domain, assignees, a reply lock) | M | 4 |
| 8 | **Calendars** (per person and company, subscribable feeds, invites from the company domain, busy times from a secret calendar link) = the booking item | M | 4 |
| 9 | **Meetings** (Cloudflare RealtimeKit video, recording only when everyone agrees, transcript → summary, decisions, tasks, issues, cards) | M | 4 |
| 10 | **MCP for outside agents** (done, 6 Dec 2026: this is now the product): Claude, ChatGPT, Cursor and others connect to a company with the user's rights, one full access level. [How to connect](https://openpolsia.com/mcp), [plan](research/mcp-for-outside-agents.md) | M | 4 |
| 11 | Push notifications and the phone home-screen app | S | 3 |
| 12 | Outside Zoom, Meet and Teams meetings through Recall.ai | S | 3 |
| 13 | Shared channels with customers (magic link, treated as untrusted) | S–M | 3 |
| 14 | Privacy kit (DPIA, works-council template, "What the AI sees", retention, export) | S | 3 (5 for EU B2B) |
| 15 | Slack app (the agent inside Slack, cards with buttons) | M | 2–3 |
| 16 | Google and Microsoft calendar sign-in | M + verification | 3 |
| 17 | IMAP mailboxes for phone mail apps | L | 2–3 |
| 18 | Single sign-on (SAML, OIDC) | S–M | 1–2 now |

**Multiplayer v1** = steps 1–3 (about 2 weeks), then team chat (about 2 weeks). Open decisions: free seats up to N per paid company, then a price per seat (billing stays with the owner); a "Needs you" inbox per person; customers always outside the company.

## Not doing

- **Our own AI or chat.** The founder's agent does the work.
- **Agents or hired humans creating accounts** on the founder's behalf.
- **Running founders' own social, WhatsApp or ad accounts ourselves.** The platforms forbid it. (Ads run on our own ad accounts instead, one per founder company: `research/ads.md`.)
- **Outbound calls.** Cold email only personal, at most 20 a day per company, with an opt-out line.
- **Charging for MCP access itself.**
- Google's Indexing API, llms.txt as a strategy, Reddit and Hacker News automation, our own freelancer marketplace, US SMS.

## Open decisions

- How many companies are service businesses? Classify the descriptions (totals only) before building bookings and the voice button.
- Email founders about the move and the lower tiered fee?
