# OpenPolsia roadmap

Built on the [guiding principles](README.md#guiding-principles). Founders get stuck at three walls: **getting traffic, getting paid, and delivering something.** The work below exists to get them past those three walls with about 15 minutes of their own time a day.

What we steer by: the share of companies with at least one sign-up, and with at least one sale. Then trial conversion and retention of paying founders.

## Done

- **Cheap, working setup:** free users run on Haiku, trials and subscribers on Sonnet, with prompt caching.
- **Website and apps:** the website is the main app "site"; the AI builds, previews and publishes apps on their own addresses and on the founder's own domain.
- **Analytics for every app:** visits counted without cookies, with sources, pages, form submissions, AI crawlers and errors, on each app card and for the AI.
- **Sign-up forms (trial and paid):** an app's forms save sign-ups in its own database; the founder sees them on the app card.
- **"Needs you" inbox:** posts, offers, decisions and replies to customer email come as cards the founder approves, edits or rejects. The weekly update says how many wait.
- **Weekly founder update:** a default task the founder can edit, for trial and paid companies. It covers results, what the AI did, and 1 to 3 ready-to-use actions of 15 minutes each.
- **Help towards first revenue:** the AI proposes a pre-order offer and puts the founder's own payment link (Stripe, Gumroad, Lemon Squeezy) on the website.
- **Admin access for human advisors:** full read access to every company through a passkey-protected admin API (`/admin/api/*`, device login for terminal sessions such as Claude Code via `scripts/opadmin.sh`). Every call is logged. Covered in the Terms (2a).
- **From the first advisor review (29 Nov):**
  - **Chat with tools for free users** while they have credits, at 1 credit per reply that changes something.
  - **Founder email is a chat turn:** a verified email from the founder to the company address goes into the chat (marked "via email"), and the AI's reply is emailed back in the same thread.
  - **Task status:** the AI can mark tasks completed.
  - **No claims without a real action.**
  - **Email limit:** at most 20 emails a day per company. Outreach to new people is allowed if it's personal, with a "no thanks" opt-out line.
  - **"I already have a business" start:** a business profile, a 30-day growth plan and an offer page.
  - **"Surprise me" with an optional link,** and no guessing about who the founder is.
- **Your own agent over MCP (4 and 6 Dec 2026):** Claude Code, Claude and Cursor connect to a company with the founder's rights ([openpolsia.com/mcp](https://openpolsia.com/mcp)): deploys, email, secrets, domains and live Stripe, with one access level; see Multiplayer, step 10.
- **Owner monitoring:** `/admin/metrics` and a daily report show revenue against cost, the funnel and current subscriptions, plus an alert when the AI fails.

## Next

### 1. Sales agent for the list
- Sends a confirmation email to every sign-up, from the company address.
- At about 20 sign-ups, offers a "launch to your list" moment: a pre-order offer plus an email to the list, approved by the founder.

Needs: a paid sending plan (the limit of 20 emails a day per company is there).

### 2. Growth agent and the 14-day verdict (built)
The default routine "Weekly growth", for trial and paid companies, a few hours before the weekly update: it looks back at visitors, sources (`?ref=` tags) and sign-ups, runs one or two small experiments with a goal, makes small site changes itself and puts posts, outreach emails and offers in cards. It keeps a "Growth log"; the weekly update leads with its results. On day 14, and every 4 weeks after, a verdict: keep going, adjust or pivot. A pivot keeps the list and the subdomain.
Still to do: a few genuinely useful pages per company for search. Guard the domain: hide pages of inactive companies from search engines (noindex). Thousands of thin AI pages on `*.openpolsia.app` would hurt every company.

### 3. Posting to connected social accounts
Through Zernio (see "Connections to the real world", 10): a profile per company, the founder connects each account once from a card. Approve-to-post cards that really post and return the post link, with `?ref=` per channel. Reddit and marketplaces stay "post this here" cards. Fallback today: the founder posts via the card's buttons.

### 4. Booking for service companies
- **Booking page:** each company gets one at `slug.openpolsia.app/book`. The founder sets availability in the dashboard, with no calendar to connect; optionally they paste their calendar's secret iCal link so busy times are skipped. Invites (calendar REQUEST emails) and reminders come from the company address; replies are read from the inbox.
- **Video room per booking** (Cloudflare RealtimeKit), with a transcript.
- **Paid bookings,** for example "30-minute consultation, €50": the fastest first revenue for service companies.
- **Before each meeting:** a briefing from the AI.
- **After each meeting:** the founder pastes or speaks notes. The AI drafts the follow-up, the proposal and the invoice as cards.

### 5. Payments in apps via Stripe Connect Express (in progress)
- **Accounts:** each company gets its own Stripe account. Stripe carries fraud and dispute losses (Managed Risk).
- **Verification:** the founder verifies with Stripe once, in a few minutes, when the first real offer is ready. Building and testing in preview needs nothing from them.
- **A Stripe-identical API** at `stripe.openpolsia.com/v1`, with a built-in key: `env.STRIPE_KEY` in apps, `$STRIPE_KEY` for the AI. Our own Stripe key never leaves the worker.
  - Products, prices, checkout, payment links, subscriptions, invoices, coupons, refunds and the customer portal.
  - Webhooks declared in `openpolsia.json`.
  - Test mode for previews.
- **Revenue share:** by the company's revenue in a calendar month, like tax brackets: 20% of the first €100, 10% up to €1,000, 7.5% up to €10,000, 5% above. Stripe's platform pricing tool takes 20%; early each month the difference is refunded (`src/stripe-fee-rebates.ts`).
- **Approval:** money-moving actions by the AI in live mode become cards.

It makes "first sale" measurable, and principle 4 (one Google sign-up to first revenue) fully true. Open before live: the terms, VAT on digital sales (Stripe Tax), abuse prevention. Fallback today: the founder's own payment link.

### 6. AI-delivered products
A customer pays → an order arrives → the AI produces the deliverable (a plan, report, template or guide, one-off or as a subscription) → the founder approves, or it goes out automatically → it's emailed to the customer.
This makes "a company that runs while you sleep" literal.

### 7. Voice receptionist (inbound only)
- **What it does:** a "talk to us" button on the website (voice call in the browser), later a phone number for paid companies. The AI answers questions, checks fit and books a meeting. The transcript and a card go to the founder.
- **Rules:**
  - The AI always says it's an AI (EU AI Act).
  - It never calls people who didn't ask for it.
  - Calls are recorded only with consent.
  - Paid companies only, with a monthly limit. Cloudflare's voice agents cost about $0.02 per minute in English; Dutch and German voices (ElevenLabs, OpenAI Realtime) about $0.05–0.10.
  - Phone numbers through Twilio sub-accounts per company (see "Connections to the real world", 17).

AI-led meetings come later, and only for services explicitly sold as AI. Never for regulated advice (legal, financial, medical).

## App platform

Founders' apps should be able to do what a developer can do on Cloudflare, without anyone creating a Cloudflare account. Proven by a prototype (`prototypes/app-runtime/`, PR #67): apps running directly at the edge are as fast as plain Workers, and databases as their own Durable Objects scale with their number.

### The runtime (in progress)

1. **Edge serving (done, 1 Dec 2026):** static apps and worker apps without `class App` are served by the edge Worker through the Worker Loader, no longer through the company's Durable Object. Logs, counts and analytics go to it in batches.
2. **Durable Objects for apps:** every object an app uses is its own Durable Object (`AppHost`), reached directly from the edge. Several classes per app (`App`, `Room`, …) and unlimited named objects per class, each with its own code, memory, SQLite, storage and alarms; WebSockets being checked. Free: only the main object, 10 MB. Paid: 10 GB per object. Existing app databases are moved over.
3. **Cost metering and a $20/month cap per company:** usage measured per company (requests, CPU, written rows, storage, time awake), an email at 80%, apps answer "budget reached" at the cap.

Apps already have: code at the edge, R2 storage (`env.FILES`, a folder per app and environment), secrets, payments (`env.STRIPE_KEY`), crons, custom domains.

### What's still missing, compared to full Cloudflare

In this order:

| # | Missing | What it blocks today | How |
|---|---|---|---|
| 1 | **Higher limits for paid companies.** Now 50,000 visits a day for all apps together, 5,000 outgoing requests a day, 500 ms CPU and 50 fetches per request, 2 MB of code per app | Busy shops and SaaS apps; heavy work per request (exports, image editing); integrations that call many APIs | Our own limits: lift them for paid companies once the $20 cap exists |
| 2 | **Email from apps** | Password resets, order confirmations, an app's own newsletter (only the AI can send email now) | Our Resend account, from the company's own address, with limits and unsubscribe handling |
| 3 | **AI for apps** (Workers AI, Vectorize) | "Chat with your documents", semantic search, image generation, transcription, without the founder adding an API key | Our Workers AI and Vectorize, billed against the cap |
| 4 | **Queues and Workflows** | Reliable background jobs with retries ("process 10,000 orders"), multi-step processes that run for days | Partly possible with crons and alarms today, but clumsy |
| 5 | **Browser Rendering** (headless Chrome) | Screenshots, PDFs from HTML (invoices), scraping sites that need JavaScript | Our Browser Rendering, billed against the cap |
| 6 | **Apps calling each other** | Direct calls between a company's apps (microservices); now only via public https | A binding per app, scoped to the company |
| 7 | **KV and the Cache API** | Content that must load fast worldwide without one central place (Durable Objects live in one place) | Cache API or KV per app |
| 8 | **Turnstile and Access** | Bot protection on forms; login behind Cloudflare Access (own login works fine) | Turnstile keys per app from our account |
| 9 | **Analytics Engine** | Custom metrics and charts inside an app | A dataset per company |
| 10 | **Email Routing** (receiving mail per app) | An app with its own inbox, such as a support desk | Builds on the company's inbound mail |
| 11 | **Outgoing TCP and Hyperdrive** | Connecting to an existing Postgres or MySQL database | Through the outgoing gateway, with limits |
| 12 | **Realtime / RealtimeKit** (video and audio) | Video calls, live streams, voice rooms inside an app (the booking item needs this too) | Our Realtime account, billed per minute against the cap |
| 13 | **Containers** (other languages and tools) | Python, ffmpeg (video), ImageMagick, LibreOffice: video editing, document conversion, data science | Expensive per minute: paid companies only, behind the cap |
| 14 | **EU data residency** | B2B customers in Europe who require that their data stays in the EU (DPAs, procurement) | Durable Objects pinned to the EU jurisdiction per app, plus R2 in the EU; stated in our DPA |
| 15 | **"Sign in with Google" (and Microsoft) for apps** | Logins for an app's own users without the founder creating a Google or Microsoft OAuth app | OpenPolsia's verified OAuth app as a login service for apps, scoped per app |
| 16 | **Document processing** | Reading PDF and DOCX files (CVs, invoices, contracts) inside apps | A service for apps (text and structure out), billed against the cap; DOCX to PDF may need Containers (13) |

**Test for B2B SaaS:** an eval scenario "build a simple recruitment CRM for a small agency, with a LinkedIn integration and CV upload". When the AI can build that end to end, the platform is ready for real B2B software. Building a new platform that hosts other people's companies again (running others' code, being a payments platform, custom domains for its customers) stays out on purpose.

### Developer workflow

The loop OpenPolsia itself is built with (a builder opens a PR, an independent reviewer checks it, fixes, merge, deploy, test scenarios), available inside OpenPolsia for every company, for the AI and for human engineers alike. Today a company has preview and live per app (deploy, test, promote, rollback), preview-first data scripts with undo points, and a Git repo per company that only mirrors the documents (clone, no push).

1. **Git as the source of truth, for apps that want it:** engineers and the AI push to the company repo; a push to a branch updates the documents, so everything stays in one place.
2. **A preview per branch:** its own address and its own Durable Objects (cheap with the new runtime), starting from seed data or a copy of live data with personal data scrubbed.
3. **Checks (CI) declared in the repo** (`openpolsia.json`), run on every push against the branch's preview: smoke tests (URLs that must answer 200), unit tests run in the same sandbox through the Worker Loader, and test scenarios in plain English (like our evals). Results show as a status on the branch.
4. **PRs as cards:** "change X: preview link, diff summary, checks passed, reviewed". An independent AI reviewer reads the diff in a fresh context and posts its findings; humans can review too.
5. **Merge to main is live:** automatic after the checks pass, with one-click rollback. Data migrations in the PR run on the branch preview first (the existing preview-first rule).
6. **Issues, built in:** a ticketing system per repo, readable and writable like GitHub Issues and shown on the repos host (`<slug>-repos.openpolsia.com`) next to the code, branches and PRs. Issues can be labelled, assigned to the AI or a person, and closed by a PR ("fixes #12"). Customers' bug reports (from an app's feedback form or the company inbox) and the founder's requests can become issues; the AI picks issues up and opens PRs. One system with the company's tasks, not two: an issue is the code view of a task.
7. **GitHub for teams that want it (route B, optional):** a GitHub app that syncs the company repo, PRs and issues both ways; GitHub Actions can deploy through OpenPolsia with a deploy token.

New: pushes, branch previews, the check runner, PR cards with the reviewer, merge-to-live, issues, the GitHub sync. Effort: steps 1 to 5 about a week, issues a few days, the GitHub sync a separate medium step.


## Multiplayer: the whole company in OpenPolsia

A company is rarely one person. Founders, co-founders, freelancers, customers and AI agents work in one place, with all team communication inside OpenPolsia, so the AI can take part in everything it is invited to. Research, design and sources: [research/multiplayer-and-team.md](research/multiplayer-and-team.md).

Principles: one product (you can start alone; multiplayer is there from day one); every action is attributed to a person or an agent and logged; approvals go to whoever holds the permission (money: owners and admins only); agents never get more rights than whoever created them, and an owner approves each new agent; the AI reads only where it is invited (never DMs between people); it never scores or ranks people (keeps us out of the AI Act's high-risk category).

| # | Step | Effort | Impact |
|---|---|---|---|
| 1 | **Members, roles, invitations** (Better Auth organization plugin; one permission check replacing the ~20 owner checks; ownership transfer) | M | 5 |
| 2 | **Attribution and audit** (authors on chat, assignees on tasks, who may decide each card, an Activity log; prompts say who is talking) | S–M | 5 |
| 3 | **Approval permissions** (money cards for owners and admins with limits; email from any member, with that member's rights; untrusted text lowers a run's rights) | S | 4 |
| 4 | **Team chat** (Slack-like channels, threads, DMs on Durable Objects with WebSockets; the AI as a member; cards in chat; search; files; email digest) | M | 5 |
| 5 | **Guests and freelancers** (a scoped role) and invitations proposed by agents as cards | S | 4 |
| 6 | **Agent identities** (service accounts with a scope within their creator's, approved by an owner card, company keys, revocation) | M | 4 |
| 7 | **Email per person and shared inboxes** (`name@` and `support@` on the company domain, assignees, a reply lock) | M | 4 |
| 8 | **Calendars** (per person and company, subscribable feeds, invites from the company domain, busy times from a secret calendar link) = the booking item | M | 4 |
| 9 | **Meetings** (Cloudflare RealtimeKit video, recording only when everyone agrees, transcript → summary, decisions, tasks, issues, cards) | M | 4 |
| 10 | **MCP for outside agents** (in progress): Claude and others connect to a company with the user's rights, read or work. Read (4 Dec 2026, PR #102) and Build (PR #103) are replaced by one full access level (6 Dec 2026): email, secrets, domains, company settings and live Stripe too. [How to connect](https://openpolsia.com/mcp), [plan](research/mcp-for-outside-agents.md) | M | 4 |
| 11 | Push notifications and the phone home-screen app | S | 3 |
| 12 | Outside Zoom, Meet and Teams meetings through Recall.ai | S | 3 |
| 13 | Shared channels with customers (magic link, treated as untrusted) | S–M | 3 |
| 14 | Privacy kit (DPIA, works-council template, "What the AI sees", retention, export) | S | 3 (5 for EU B2B) |
| 15 | Slack app (the agent inside Slack, cards with buttons) | M | 2–3 |
| 16 | Google and Microsoft calendar sign-in | M + verification | 3 |
| 17 | IMAP mailboxes for phone mail apps | L | 2–3 |
| 18 | Single sign-on (SAML, OIDC) | S–M | 1–2 now |

**Multiplayer v1** = steps 1–3 (about 2 weeks), then team chat (about 2 weeks). Open decisions: free seats up to N per paid company, then a price per seat (billing stays with the owner); a "Needs you" inbox per person; customers always outside the company.

## Connections to the real world

OpenPolsia is one account for everything: it holds the accounts with outside services and gives each company and its agents limited access, so nobody has to sign up, verify or paste keys. Human steps aren't skipped. OpenPolsia does each one once, for everyone, and stands behind what the agents do. Where a service allows it, each company gets its own identity under our account (its own Stripe account, email domain, Cloudflare hostname, phone sub-account), so one bad company can't get everyone banned.

Ways to close a gap:
- **A. OpenPolsia's account, with an identity per company under it.**
- **B. The founder connects their own account once.** For platforms that forbid accounts run by a platform (social networks, WhatsApp, ad platforms until we have credit with them).
- **C. Build it ourselves.** No outside account needed.

Researched 30 Nov 2026 against official docs and pricing; details for credits and hiring in [research/company-credits.md](research/company-credits.md) and [research/hiring-humans.md](research/hiring-humans.md). Effort: S = under a day, M = 2 to 5 days, L = more than a week. Impact 1 to 5, weighted across the businesses founders start. Sorted by impact per unit of effort.

### Now: small effort, big impact

| # | What | Route | Effort | Impact | Why |
|---|---|---|---|---|---|
| 1 | **Index gate and abuse controls**: company sites are noindex until the founder approves "go public" and the site has real content; `ugc` on user links; an abuse policy; an alert when one company makes too many pages | C | S | 5 | Google's spam policies (scaled content, site reputation abuse) describe thin AI sites on one domain. One phishing subdomain can get openpolsia.com flagged by Safe Browsing. Protects every other channel |
| 2 | **The walls log**: count `requestSecret` per service and every task that fails on a sign-up or a missing tool | C | S | 4 | Measured demand sets the order of everything below |
| 3 | **Discoverability without accounts**: sitemap, robots.txt, canonicals, IndexNow (Bing, Copilot, Yandex, Naver, Seznam), schema.org (Organization, Product+Offer, SoftwareApplication, LocalBusiness) | C | S | 3 | No sign-ups at all. Product markup also qualifies shops for Google's merchant listings |
| 4 | **Search Console and Bing Webmaster for openpolsia.com**: clicks, queries and Copilot citations per company, fed to the growth agent | A | S | 3 | One DNS record; manual-action alerts reach us |
| 5 | **Digital delivery**: signed download links after payment, licence keys, the EU withdrawal-waiver checkbox | C + Stripe | S | 5 (digital) | The first thing most companies can sell |
| 6 | **Booking page with email invites** (item 4): invites from the company address; the founder pastes a calendar's secret iCal link so we see busy times without OAuth | C | S–M | 5 (services) | Paid bookings are the fastest first revenue for services |
| 7 | **A video room per booking** with Cloudflare RealtimeKit (10,000 minutes a month free per account, then $0.002/min), with a transcript for the follow-up cards | A | S | 4 (B2B) | Same Cloudflare account. Covers most of what a notetaker does |
| 8 | **Newsletter, review requests, support chat** on the company site | C | S each | 3 | We already have email, the agent and the inbox |
| 9 | **Bookkeeping pack**: a monthly CSV and PDFs from Stripe data for the founder or their accountant | C | S | 3 | Stripe data is enough at first |

### Next: medium effort, big impact

| # | What | Route | Effort | Impact | Why and how |
|---|---|---|---|---|---|
| 10 | **Social posting via Zernio** (formerly Late): a profile per company, the founder connects LinkedIn, Instagram, Facebook, X, TikTok, Threads, YouTube or Pinterest once from a card, and "post this by hand" cards become "approve and publish" | B | M | 5 | Zernio has passed the platform reviews. First 2 accounts free, then $1 to $6 per account a month. Upload-Post is the fallback (about $2 per company). Set the AI-content flags. TikTok requires a human check per post, which our cards already do |
| 11 | **Company credits**: the founder tops up a balance (Stripe Checkout); budgets, approval cards above an amount, and one ledger. OpenPolsia sells every item bought with credits in its own name (infrastructure, domains, phone numbers, freelancers, ads through our agency accounts) and pays suppliers with its own Stripe Issuing cards (one card per company or task, with limits) | C + Stripe | S–M | 4 | Unlocks paid items 12, 14, 15, 17, 19 and 20. Not e-money because only OpenPolsia accepts the credits: no transfers between companies, no cash-out, refund on closing, an expiry date. No VAT at top-up; VAT is due on each item when credits are spent. Later: revenue fills the balance, cards or accounts per company (Stripe Issuing on connected accounts or Treasury, Airwallex or Wise for founders outside the EEA) |
| 12 | **Domains via Cloudflare's Registrar API** (beta since April 2026): the agent suggests and checks, the founder approves a card, the founder is the registrant, we're the technical contact | A | S–M | 4 | At cost (.com about $10.50/year), DNS already on Cloudflare. Openprovider (NL reseller API) as fallback for scale and .nl |
| 13 | **VAT: Stripe Tax on every company's account**, plus a one-time "register for VAT / OSS" card and a quarterly OSS report | A + B | M | 5 (EU digital) | Stripe only calculates; registering stays the founder's step. Non-EU sellers owe EU VAT from the first euro |
| 14 | **"Talk to us" voice button** on the website with Cloudflare's voice agents (about $0.02/min in English); ElevenLabs or OpenAI Realtime mini for Dutch and German. Fixed AI disclosure as the first sentence, a minute cap | C | M | 3–4 | No phone number needed. Inbound only |
| 15 | **Hire a human**: guardrails, a "Hire a human" card, and one thin broker over existing services: Tendem by Toloka first (copy, research, design feedback, data work; quoted, then approved; Toloka employs the experts), Prolific (interviews, usability tests, surveys; full API), Freelancer.com (design, video, translation, admin support; the only big marketplace where awarding and paying works by API) | A | M | 4 | No marketplace of our own: no matching, no escrow. Paid from company credits (11). Fixed price per deliverable, at least $12/h, a disclosure line in every brief. Forbidden: accounts, SMS codes, CAPTCHAs, reviews, posing as someone, regulated work. Upwork and Fiverr only search and draft: a human still confirms and pays there |
| 16 | **Separate domain for company sites**: done, `<slug>.openpolsia.app` (`src/hosts.ts`). Still to do: the Public Suffix List once we're big enough, so companies are separate sites from each other too | C | M | 4 | What GitHub, Vercel and Cloudflare do. Keeps a Safe Browsing flag or a spam action on one company away from openpolsia.com |
| 17 | **Phone numbers per company** under an OpenPolsia Twilio ISV profile, a sub-account per company; calls go to the voice agent (14) | A | M | 4 (local) | US local and UK mobile need no papers; Dutch and German numbers need a KvK or trade register extract (a card). Never share numbers between companies |
| 18 | **Google Ads, run by the AI** in the founder's own account (founder adds a card once, about 15 minutes, and links it to our manager account). Caps, approval cards, blocked categories, a kill switch | B | M | 4 | Route A needs monthly invoicing (a year of history with Google). Apply for API access now; approval takes weeks |
| 19 | **Print-on-demand via Printful** (or Gelato for EU production) | A | M | 5 (physical) | Physical products with no stock, fully agent-run |
| 20 | **Search Console for founders' own domains**: we verify through DNS and add the founder as owner | A | M | 3 | 1,000 properties per account, so spread over service accounts |

### Later: large effort or narrow impact

| # | What | Route | Effort | Impact | Note |
|---|---|---|---|---|---|
| 21 | **WhatsApp** through Twilio's Tech Provider program: the founder signs in to Meta once (no route avoids it since 2025), we attach the company's Twilio number | B | M + weeks | 5 (EU local B2C) | Start Meta business verification now. An inbound receptionist isn't limited by WhatsApp's sending limits |
| 22 | **Meta ads** in the founder's account | B | M–L | 3 | App Review and business verification first |
| 23 | **Google Merchant Center** sub-accounts (Merchant API), then Microsoft Merchant Center | A | L | 4 (shops) | Only for shops past the index gate with checkout, returns and contact details |
| 24 | **AI shopping**: ChatGPT merchants (US, waitlist) and Stripe's Agentic Commerce Suite (ask whether it covers Connect) | A | S to apply | 3 (shops) | Apply now; build when admitted |
| 25 | **Bluesky, Telegram, Discord** directly | B | S | 2 | Free and quick, small audiences |
| 26 | **Meeting bot for outside meetings** (Recall.ai, $0.50 an hour) | A | S | 3 (B2B) | When clients send their own Zoom, Meet or Teams link |
| 27 | **B2B contact data** (Hunter, Dropcontact) | A | M | 3 (services) | GDPR assessment, a separate sending subdomain, no Germany or Austria, founder approves the first campaign |
| 28 | **Accounting** (Moneybird, Xero), **shipping** (Sendcloud), **physical mail** (Pingen) | B / A | M | 2 | After the bookkeeping pack |
| 29 | **Founder-run kits**: Product Hunt, G2/Capterra, Trustpilot, Google Business Profile (physical locations only), marketplaces (Etsy, bol.com, Amazon) | B | S each | 2 | The agent drafts; the founder submits, because these need a verified human |

### Start now: the slow approvals (platform owner)

These take days to weeks and block items above, so start them before building:
- Twilio: an "ISV Reseller or Partner" Trust Hub profile (17).
- Meta business verification, for WhatsApp (21) and the Marketing API (22).
- Google Ads manager account and API access, plus brand verification (18).
- ChatGPT merchants form and the Stripe Agentic Commerce waitlist (24).
- Cloudflare: accept the Registrar agreement and ask about the domain cap and registering for customers (12).
- Emails: Toloka (Tendem quotes approved by API, one account for many companies), Freelancer.com (agent-run client accounts allowed), Prolific (studies for our customers), Stripe (Issuing for agents for our own business; Issuing and Balance Transfers on Express accounts in the EEA; Treasury for platforms in the EU; credits for our own services).
- Advice: Dutch fintech counsel (credits are not e-money or repayable funds; reselling as principal; not a digital labour platform under the platform work law) and a tax advisor (credits as a multi-purpose voucher or payment on account; gross revenue as principal).

### Not doing

- **OpenPolsia owning companies' social, WhatsApp or ad accounts:** the platforms forbid it or require credit we don't have.
- **Agents creating accounts elsewhere** (for example with our phone numbers for SMS codes), or humans hired to do it.
- **Google's Indexing API** (jobs and livestreams only), **llms.txt as a strategy** (generate it, but almost nobody reads it), **Reddit and Hacker News automation** (approval needed; AI-written posts and comments banned), **Mechanical Turk** (closed 30 Sep 2026), **our own freelancer marketplace** (existing services cover most work, and running one makes us a labour platform with employment presumption and DAC7 reporting; revisit only if the broker shows steady demand no service covers), **US SMS** (registration per company costs weeks and fees; email and WhatsApp cover reminders).

### Rules for every integration

- Integrate officially, once per service.
- Powers grow with proven good behaviour and revenue: limits for new companies, abuse detection, a switch per company.
- Anything that spends money goes through the wallet (11), with budgets and approval cards.
- The AI says it's an AI on calls, in chats and in briefs to humans. No calls or marketing messages without consent.

## Agents

A few roles that share the company's data, not many bots. All of them put their work in the "Needs you" inbox.

| Agent | Does | Model |
|---|---|---|
| Planner | Weekly priorities based on results | Sonnet |
| Growth | Weekly experiments, where and what to post, the verdict (2, 3) | Sonnet (trial and paid) |
| Sales and support | Inbox, list, offers, bookings (1, 4) | Haiku |
| Fulfilment | Delivers what customers bought (6) | Sonnet for paid work |

## Not now

- **Connecting founders' own ad or GitHub accounts:** goes against principle 4 and the APIs are fragile. Ads come later through OpenPolsia's own agency account (see "Connections to the real world"); social accounts for posting: item 3.
- **A general coding sandbox for founders:** costly, hard to maintain, and founders without experience can't judge the result. Containers for specific app needs (video, documents) are on the App platform list (13), later.
- **Outbound calls:** regulated, and they damage trust. Cold email is allowed, but only personal, at most 20 a day per company, with an opt-out line.
- **More documents at setup:** that's output, not results.

## Open decisions

- How many companies are service businesses? Classify the company descriptions (totals only) before building items 4 and 7.
