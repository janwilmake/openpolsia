# Roadmap

Open Polsia is an MCP server. The founder's own agent (Claude, ChatGPT, Cursor…) connects to it and starts and runs a company with them; there is no dashboard and no company AI of our own ([research/mcp-only.md](research/mcp-only.md)). One worker, two brands: Open Polsia (openpolsia.com, openpolsia.app) and Firmkit (firmkit.cc, firmkit.cloud), the name in the stores ([research/rename-firmkit.md](research/rename-firmkit.md)).

Founders get stuck at three walls: **getting traffic, getting paid, and delivering something.** Everything below gets them past those walls with about 15 minutes of their own time a day, checked against the [guiding principles](README.md#guiding-principles). Strategy: [research/company-mcp-strategy.md](research/company-mcp-strategy.md). What waits on whom: [TODO.md](TODO.md).

## What we steer by

Per store and source (`?ref=`), the share of new connections that reach:

- a live site,
- a sign-up,
- a sale,
- and week-2 retention (still active in their second week).

Then paid companies, MRR and the platform fee. Stars and followers only as a side signal.

## Now

In this order (decided 6 Dec 2026).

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

- **Payments (done):** Stripe Connect Express, a Stripe account per company, a Stripe-identical API (`stripe.openpolsia.com/v1`, `env.STRIPE_KEY` in apps), test mode in previews. Live writes wait for the founder's click on a one-use confirm link (`src/stripe-approval-link.ts`). Fee by monthly revenue, like tax brackets: 20% of the first €100, 10% up to €1,000, 7.5% up to €10,000, 5% above; Stripe takes 20% and the difference is refunded early each month (`src/stripe-fee-rebates.ts`).
- **Email from apps (plan in progress: `research/email-from-apps.md`):** a confirmation to every sign-up, order confirmations, password resets, a "launch to your list" email at about 20 sign-ups. From the company's address, with limits and unsubscribe.

### 5. Tool waves, first-party only

Ordered by return per line of code (analysis in progress: `research/tools-roi.md`). The founder signs up nowhere else: we build it, or we hold the account with an identity per company under it, so one bad company can't get everyone banned. The one exception: OAuth to the founder's social accounts, for posting.

Candidates, from the research of 30 Nov ([company-credits.md](research/company-credits.md), [hiring-humans.md](research/hiring-humans.md)):

| Wall | Candidates |
|---|---|
| Traffic | Index gate (company sites noindex until real content and the founder's "go public"; `ugc` links; an alert on page floods). Sitemap, robots.txt, canonicals, IndexNow, schema.org. Search Console for openpolsia.com, fed to the **grow** skill. Posting to the founder's social accounts (Zernio: OAuth once per account, approve-to-post cards, `?ref=` per channel). Newsletter, review requests |
| Getting paid | Booking page with paid bookings (invites from the company address, busy times from a secret iCal link). VAT through Stripe Tax and a quarterly OSS report. Domains through Cloudflare's Registrar API. Company credits (a balance the founder tops up; unlocks every paid item) |
| Delivering | Digital delivery (signed download links, licence keys, the EU withdrawal-waiver checkbox). Products the founder's agent makes after a payment (a plan, report or template; approved, then emailed). A video room per booking (RealtimeKit, with a transcript). An inbound "talk to us" voice button that says it's an AI. Phone numbers per company (Twilio sub-accounts). Print-on-demand (Printful, Gelato). Bookkeeping pack from Stripe data. Hire a human (Tendem, Prolific, Freelancer.com; paid from credits) |

Out, because the founder would need an account elsewhere: ads in the founder's Google or Meta account, WhatsApp (Meta sign-in), accounting and shipping tools, Product Hunt, G2, Trustpilot and marketplaces (the agent drafts, the founder submits).

Slow approvals to start before building: Twilio ISV profile, the Cloudflare Registrar agreement, Stripe Issuing for credits, Toloka, Freelancer.com and Prolific, Dutch fintech counsel and a tax advisor on credits.

Rules for every tool: integrate officially, once per service; powers grow with proven behaviour and revenue (limits for new companies, a switch per company); spending goes through credits with budgets and approval cards; the AI says it's an AI on calls, in chats and in briefs to humans; no calls or marketing messages without consent.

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

Founders' apps should do what a developer can do on Cloudflare, without anyone creating a Cloudflare account. The runtime is done: apps served at the edge through the Worker Loader (1 Dec 2026); every object an app uses is its own Durable Object (`AppHost`); metering per company per month, a monthly budget that stops apps, and higher limits for paid companies, checked against Cloudflare's own numbers.

Apps have: code at the edge, Durable Objects with SQLite, R2 storage (`env.FILES`), secrets, payments (`env.STRIPE_KEY`), crons, custom domains. Still missing, in this order:

| # | Missing | What it blocks today | How |
|---|---|---|---|
| 1 | **Email from apps** | Sign-up confirmations, password resets, order confirmations, an app's own newsletter | Now, 4 |
| 2 | **AI for apps** (Workers AI, Vectorize) | "Chat with your documents", semantic search, transcription, without an API key from the founder | Ours, billed against the budget |
| 3 | **Queues and Workflows** | Reliable background jobs with retries, processes that run for days | Partly possible with crons and alarms, but clumsy |
| 4 | **Browser Rendering** | Screenshots, PDFs from HTML (invoices), scraping sites that need JavaScript | Ours, billed against the budget |
| 5 | **Apps calling each other** | Direct calls between a company's apps; now only via public https | A binding per app, scoped to the company |
| 6 | **KV and the Cache API** | Content that must load fast worldwide | Cache API or KV per app |
| 7 | **Turnstile** | Bot protection on forms | Keys per app from our account |
| 8 | **Analytics Engine** | Custom metrics and charts inside an app | A dataset per company |
| 9 | **Email Routing per app** | An app with its own inbox, such as a support desk | Builds on the company's inbound mail |
| 10 | **Outgoing TCP and Hyperdrive** | Connecting to an existing Postgres or MySQL database | Through the outgoing gateway, with limits |
| 11 | **Realtime** (video and audio) | Video calls, voice rooms, the video room per booking | Ours, billed per minute against the budget |
| 12 | **Containers** | Python, ffmpeg, ImageMagick, LibreOffice | Paid companies only, behind the budget |
| 13 | **EU data residency** | European B2B customers who require it | Durable Objects and R2 pinned to the EU per app |
| 14 | **"Sign in with Google" for apps** | Logins for an app's users without the founder's own OAuth app | Our verified OAuth app as a login service, scoped per app |
| 15 | **Document processing** | Reading PDF and DOCX (CVs, invoices, contracts) | A service for apps; DOCX to PDF may need Containers |

**Test for B2B SaaS:** the founder's agent builds "a simple recruitment CRM for a small agency, with a LinkedIn integration and CV upload" end to end.

## Developer workflow

The loop Open Polsia itself is built with (a PR, an independent review, fixes, merge, deploy, test scenarios), for every company, for the founder's agent and human engineers alike. Today: preview and live per app, preview-first data scripts with undo points, and a Git repo per company that mirrors the documents (commits through the MCP, read-only clone links).

1. **Git as the source of truth**, for apps that want it: a push to a branch updates the documents.
2. **A preview per branch**, with its own Durable Objects, from seed data or scrubbed live data.
3. **Checks declared in the repo** (`openpolsia.json`), run on every push against the branch preview: URLs that must answer 200, unit tests through the Worker Loader, test scenarios in plain English.
4. **PRs as cards** in pendingApprovals: preview link, diff summary, checks, an independent review in a fresh context.
5. **Merge to main is live**, after the checks, with one-click rollback.
6. **Issues, built in**, on the repos host next to the code; customers' bug reports and the founder's requests become issues the agent picks up.
7. **GitHub sync** (optional), both ways, for teams that want it.

Steps 1 to 5 about a week, issues a few days, the GitHub sync a separate medium step.

## Multiplayer

The MCP is the way in for every agent: anyone's Claude, ChatGPT or Cursor works on a company with the rights of the person who connected it. Today that is one person per company, with one full access level per connection (`listConnections`, `revokeConnection`). Multiplayer adds the other people. Research: [research/multiplayer-and-team.md](research/multiplayer-and-team.md).

Principles: every action is attributed to a person and their connection, and logged; approvals go to whoever holds the permission (money: owners and admins only); an agent never has more rights than its person; we never score or rank people.

| # | Step | Effort | Impact |
|---|---|---|---|
| 1 | **Members, roles, invitations**: each member connects their own agent; one permission check; ownership transfer | M | 5 |
| 2 | **Attribution and audit**: every tool call and card tied to a person and connection; an activity log | S–M | 5 |
| 3 | **Approval permissions**: money cards for owners and admins, with limits | S | 4 |
| 4 | **Guests and freelancers**: a scoped role | S | 4 |
| 5 | **Scoped connections**: read-only or per-app access within the person's own rights | M | 4 |
| 6 | **Email per person and shared inboxes** (`name@`, `support@`), with assignees | M | 4 |
| 7 | **Calendars and meetings**: the booking page per person, RealtimeKit video, transcript to tasks and cards | M | 4 |
| 8 | **Privacy kit**: DPIA, "what the agents see", retention, export | S | 3 (5 for EU B2B) |
| 9 | **Single sign-on** (SAML, OIDC) | S–M | 1–2 now |

Team chat, push notifications and a phone app went with the dashboard: each person works through their own agent. Open: free seats up to N per paid company, then a price per seat.

## Not doing

- **Our own AI or chat.** The founder's agent does the work.
- **Accounts elsewhere for the founder** (except OAuth to social accounts for posting), and agents or hired humans creating accounts anywhere.
- **Running founders' social, WhatsApp or ad accounts ourselves.** The platforms forbid it.
- **Outbound calls.** Cold email only personal, at most 20 a day per company, with an opt-out line.
- **Charging for MCP access itself.**
- Google's Indexing API, llms.txt as a strategy, Reddit and Hacker News automation, our own freelancer marketplace, US SMS.

## Open decisions

- How many companies are service businesses? Classify the descriptions (totals only) before building bookings and the voice button.
- Email founders about the move and the lower tiered fee? Count lost disputes like refunds (no fee)?
