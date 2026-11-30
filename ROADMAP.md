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
- **Owner monitoring:** `/admin/metrics` and a daily report show revenue against cost, the funnel and current subscriptions, plus an alert when the AI fails.

## Next

### 1. Sales agent for the list
- Sends a confirmation email to every sign-up, from the company address.
- At about 20 sign-ups, offers a "launch to your list" moment: a pre-order offer plus an email to the list, approved by the founder.

Needs: a paid sending plan (the limit of 20 emails a day per company is there).

### 2. Growth agent and the 14-day verdict (built)
The default routine "Weekly growth", for trial and paid companies, a few hours before the weekly update: it looks back at visitors, sources (`?ref=` tags) and sign-ups, runs one or two small experiments with a goal, makes small site changes itself and puts posts, outreach emails and offers in cards. It keeps a "Growth log"; the weekly update leads with its results. On day 14, and every 4 weeks after, a verdict: keep going, adjust or pivot. A pivot keeps the list and the subdomain.
Still to do: a few genuinely useful pages per company for search. Guard the domain: hide pages of inactive companies from search engines (noindex). Thousands of thin AI pages on `*.openpolsia.com` would hurt every company.

### 3. Posting to connected social accounts
OAuth or Postiz. Approve-to-post cards that really post and return the post link, with `?ref=` per channel. Reddit and marketplaces stay "post this here" cards. Fallback today: the founder posts via the card's buttons.

### 4. Booking for service companies
- **Booking page:** each company gets one at `slug.openpolsia.com/book`. The founder sets availability in the dashboard, with no calendar to connect. Invites and reminders come from the company address.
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
- **Revenue share:** 20% of revenue, taken by Stripe's platform pricing tool.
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
  - Paid companies only, with a monthly limit (voice costs roughly $0.05–0.15 per minute).

AI-led meetings come later, and only for services explicitly sold as AI. Never for regulated advice (legal, financial, medical).

## Connections to the real world

OpenPolsia is one account for everything: it holds the accounts with outside services and gives each company and its agents limited access, so nobody has to sign up, verify or paste keys. Human steps aren't skipped: OpenPolsia does each one once, for everyone, and stands behind what the agents do. Where a service allows it, each company gets its own identity under our account (its own Stripe account, email domain, Cloudflare hostname), so one bad company can't get everyone banned.

Three ways to close a gap:
- **A. OpenPolsia's account, with an identity per company under it.**
- **B. The founder connects their own account once (one click).** This is for platforms that forbid AI-created accounts.
- **C. Build it ourselves,** with no outside account needed.

| Channel | What's missing | Route | Importance | Effort |
|---|---|---|---|---|
| **Webshop / selling** | products, cart, checkout, subscriptions, invoices | C + Stripe (item 5) | ★★★★★ | in progress |
| **Social media posting** | Instagram, LinkedIn, X, TikTok, Facebook, YouTube, Reddit | B: one-click connect, then the agent posts (item 3) | ★★★★★ | medium (each platform's app review; one aggregator API covers many) |
| **Search (SEO)** | Google Search Console, Bing: indexing, sitemaps, search terms | A: we control DNS, so we can verify domains ourselves | ★★★★ | small |
| **Booking & meetings** | booking page, calendar, invitations, video calls | C: own booking app, invites by email (no Google needed), video rooms from a video API (item 4) | ★★★★ (B2B, services) | small to medium |
| **Phone, SMS, WhatsApp** | a number per company, texts, WhatsApp Business, an AI that answers and calls | A: numbers per company under our account (for example Twilio); WhatsApp through Meta's API for platforms (item 7) | ★★★★ (local, B2C) ★★ (SaaS) | medium (EU numbers need address and ID papers; WhatsApp needs Meta's business verification) |
| **Ads** | Google, Meta, Microsoft, TikTok | A: ad accounts under an OpenPolsia agency account; we pay and recover it from revenue | ★★★★ leverage, but it spends money | medium (API access approval; one policy violation can hit our agency account) |
| **Own domain name** | buying a domain for the company | A: a registrar with an API, paid from credit or revenue | ★★★ | small |
| **Physical products** | print-on-demand (Printful, Printify), shipping labels (Sendcloud) | A | ★★★ (no stock, fully agent-run) | small to medium |
| **Marketplaces** | Etsy, Amazon, bol.com, App Store | B: the seller must be verified by a human | ★★ | large |
| **Google Business Profile** | being found on Maps for local businesses | B: verification by postcard or video | ★★★ (local) | small, but needs a human |
| **Outreach data** | finding and enriching contacts (Apollo, Hunter) | A | ★★★ (B2B) | small; GDPR needs care |
| **Accounting, VAT** | bookkeeping (Moneybird, Exact), VAT for EU digital sales | A or B, plus Stripe Tax | ★★ now, ★★★★ at revenue | medium |
| **Physical mail** | letters, postcards (Lob) | A | ★ | small |

**Order, by what it does for revenue:**
1. **Selling.**
2. **Social posting with one-click connect.**
3. **Search Console, plus booking and meetings.**
4. **Phone and WhatsApp:** start with numbers and SMS, then a voice AI.
5. **Ads:** only once a traction score decides where money goes, with budget limits and approval cards.
6. **The rest,** depending on what kinds of businesses founders start.

**Rules for every integration:**
- Integrate officially, once per service. Never have agents create accounts elsewhere, for example with our phone numbers for SMS codes.
- Powers grow with proven good behaviour and revenue: limits for new companies, abuse detection, and a switch per company.
- **The walls log steers the order.** Count every `requestSecret` per service, and every task that fails on a sign-up. The services agents miss most come first.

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
- **A coding sandbox for "real software":** costly, hard to maintain, and founders without experience can't judge the result.
- **Outbound calls:** regulated, and they damage trust. Cold email is allowed, but only personal, at most 20 a day per company, with an opt-out line.
- **More documents at setup:** that's output, not results.

## Open decisions

- How many companies are service businesses? Classify the company descriptions (totals only) before building items 4 and 7.
