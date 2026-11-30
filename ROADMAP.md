# OpenPolsia roadmap

Built on the [guiding principles](README.md#guiding-principles). Founders get stuck at three walls: **getting traffic, getting paid, and delivering something.** The work below exists to get them past those three walls with about 15 minutes of their own time a day.

What we steer by: the share of companies with at least one sign-up, and with at least one sale. Then trial conversion and retention of paying founders.

## Done

- **Cheap, working setup:** free users run on Haiku, trials and subscribers on Sonnet, with prompt caching. A failed setup is redone once, when the owner comes back.
- **Sign-ups and visitor counts on every company website:** any form with an email field saves sign-ups. Visits are counted without cookies, sources are tracked, and the dashboard shows a Website card with a CSV export.
- **Weekly founder update:** a default task the founder can edit, for trial and paid companies. It covers results, what the AI did, and 1 to 3 ready-to-use actions of 15 minutes each.
- **Help towards first revenue:** the AI proposes a pre-order offer and puts the founder's own payment link (Stripe, Gumroad, Lemon Squeezy) on the website.
- **Admin access for human advisors:** full read access to every company through a passkey-protected admin API (`/admin/api/*`, device login for terminal sessions such as Claude Code via `scripts/opadmin.sh`). Every call is logged. Covered in the Terms (2a).
- **From the first advisor review (29 Nov):**
  - **Chat with tools for free users** while they have credits, at 1 credit per reply that changes something.
  - **Founder email is a chat turn:** a verified email from the founder to the company address goes into the chat (marked "via email"), and the AI's reply is emailed back in the same thread.
  - **Task status:** the AI can mark tasks completed.
  - **Best page served:** the website home serves the best HTML page.
  - **No claims without a real action.**
  - **Email limit:** at most 20 emails a day per company. Outreach to new people is allowed if it's personal, with a "no thanks" opt-out line.
  - **"I already have a business" start:** a business profile, a 30-day growth plan and an offer page.
  - **"Surprise me" with an optional link,** and no guessing about who the founder is.
- **Owner monitoring:** `/admin/metrics` and a daily report show revenue against cost, the funnel and current subscriptions, plus an alert when the AI fails.

## Next

### 1. "Needs you" inbox
Every agent produces cards: a post to publish, an offer to approve, an email to a lead, a price to choose. The founder approves, edits or rejects them, on mobile or by replying to an email. Nothing goes out without approval.
This is the founder's 15 minutes as a queue, and the reason to come back (principles 3 and 5). The weekly update becomes "you have 4 cards waiting".

### 2. Sales agent for the list
- Sends a confirmation email to every sign-up, from the company address.
- At about 20 sign-ups, offers a "launch to your list" moment: a pre-order offer plus an email to the list, approved by the founder.
- Answers inbound email, and escalates to the founder when needed.

Needs: a paid sending plan, and a sending limit per company so one company can't hurt deliverability for all.

### 3. Growth agent and the 14-day verdict (built)
The default routine "Weekly growth", for trial and paid companies, a few hours before the weekly update: it looks back at visitors, sources (`?ref=` tags) and sign-ups, runs one or two small experiments with a goal, makes small site changes itself and puts posts, outreach emails and offers in cards. It keeps a "Growth log"; the weekly update leads with its results. On day 14, and every 4 weeks after, a verdict: keep going, adjust or pivot. A pivot keeps the list and the subdomain.
Still to do: a few genuinely useful pages per company for search. Guard the domain: hide pages of inactive companies from search engines (noindex). Thousands of thin AI pages on `*.openpolsia.com` would hurt every company.

### 4. Posting to connected social accounts
OAuth or Postiz. Approve-to-post cards that really post and return the post link, with `?ref=` per channel. Reddit and marketplaces stay "post this here" cards. Fallback today: the founder posts via the card's buttons.

### 5. Booking for service companies
- **Booking page:** each company gets one at `slug.openpolsia.com/book`. The founder sets availability in the dashboard, with no calendar to connect. Invites and reminders come from the company address.
- **Paid bookings,** for example "30-minute consultation, €50": the fastest first revenue for service companies.
- **Before each meeting:** a briefing from the AI.
- **After each meeting:** the founder pastes or speaks notes. The AI drafts the follow-up, the proposal and the invoice as cards.

### 6. Payments in apps via Stripe Connect Express
The founder onboards in minutes; apps take payments with `env.PAYMENTS.checkout`; webhooks land in the app's database and in the dashboard's revenue; an optional platform fee. It makes "first sale" measurable, and principle 4 (one Google sign-up to first revenue) fully true. Open questions: VAT on digital sales (Stripe Tax), terms, abuse prevention. Fallback today: the founder's own payment link.

### 7. AI-delivered products
A customer pays → an order arrives → the AI produces the deliverable (a plan, report, template or guide, one-off or as a subscription) → the founder approves, or it goes out automatically → it's emailed to the customer.
This makes "a company that runs while you sleep" literal.

### 8. Voice receptionist (inbound only)
- **What it does:** a "talk to us" button on the website (voice call in the browser), later a phone number for paid companies. The AI answers questions, checks fit and books a meeting. The transcript and a card go to the founder.
- **Rules:**
  - The AI always says it's an AI (EU AI Act).
  - It never calls people who didn't ask for it.
  - Calls are recorded only with consent.
  - Paid companies only, with a monthly limit (voice costs roughly $0.05–0.15 per minute).

AI-led meetings come later, and only for services explicitly sold as AI. Never for regulated advice (legal, financial, medical).

## Agents

A few roles that share the company's data, not many bots. All of them put their work in the "Needs you" inbox.

| Agent | Does | Model |
|---|---|---|
| Planner | Weekly priorities based on results | Sonnet |
| Growth | Weekly experiments, where and what to post, the verdict (3, 4) | Sonnet (trial and paid) |
| Sales and support | Inbox, list, offers, bookings (2, 5) | Haiku |
| Fulfilment | Delivers what customers bought (7) | Sonnet for paid work |

## Not now

- **Connecting ad or GitHub accounts:** goes against principle 4, the APIs are fragile, and ads cost founders money. Social accounts for posting: item 4.
- **A coding sandbox for "real software":** costly, hard to maintain, and founders without experience can't judge the result.
- **Outbound calls:** regulated, and they damage trust. Cold email is allowed, but only personal, at most 20 a day per company, with an opt-out line.
- **More documents at setup:** that's output, not results.

## Open decisions

- Should the chat be able to use remaining task credits (tools) for users without a subscription? Recommended: yes, at 1 credit per change.
- How many companies are service businesses? Classify the company descriptions (totals only) before building items 5 and 8.
