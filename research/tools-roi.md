# Tools ROI: what to build next

6 December 2026. Which new tools give a founder the most per line of code, given what Firmkit already has (`src/tools/`, `src/mcp-*.ts`, the six skills). The goal, in Jan's words: "starting a company is hard because of the forest of tools to learn; one Google login and a connection to your Claude gives you access to all tools you need."

The rules:

- **First-party first.** The founder signs in with Google once. Tools that need a sign-up elsewhere (WhatsApp, accounting, shipping, marketplaces) are still candidates, but score lower: every extra account is friction. Connecting the founder's own social accounts by OAuth is the accepted exception (we post for them).
- **Platform or recipe** (Jan, 6 Dec 2026; also in the [README](../README.md#platform-or-recipe)). A tool goes into the platform (an MCP tool or an app API we run) only if at least one test holds:
  1. **Our account**: it needs an account, key or contract only we can hold (Stripe, our sending domain, OAuth apps for X and LinkedIn, AI providers, the registrar).
  2. **Shared risk**: it puts something shared at risk (email reputation, platform limits, abuse, moderation), so it needs our caps, monitoring and a kill switch.
  3. **Money or public**: it moves money or acts in the founder's name in public, so it needs the approval card.
  4. **Infrastructure**: an app can't run it itself (scheduled jobs, browser rendering, scheduled posting, sitemaps and IndexNow).

  Everything else is a **recipe**: the founder's AI builds it into their app from our primitives (database, files, email from apps, AI in apps, `?ref` analytics), with a skill section, a tested template and ideally an eval, so it comes out right every time. A recipe moves into the platform only when many companies rebuild it and it often goes wrong or gets risky.

## Summary

- **Waves 1 to 9 are done**, wave 10 partly. Live: launch kit, legal pages, invoices, email from apps, downloads, AI in apps, screenshots and PDFs, social posting on most networks, scheduled posts, the newsletter, booking, SEO basics and the funnel by source.
- **Platform in progress:** AI in apps 2.0 and team accounts for social ([#196](https://github.com/janwilmake/openpolsia/pull/196)).
- **Both recipe batches are done** (A: #278, #282, #285, #288; B: #299 customer list, #300 shop, #301 bookkeeping, #302 brand kit). Each is a skill section, a template and an eval: about half a day, so they batch.
- **Moved to recipe**, because no platform test holds: short links + QR, the customer list (CRM), A/B tests, webhooks. Forms, waitlist, shop and support already were.
- **Then platform by score:** VAT (Stripe Tax), Google login for apps, domain purchase. The rest of social posting II waits on approvals, not code.
- **Top priority (Jan, 7 Dec 2026): paid ads, first-party** ([ads.md](ads.md)): on our own ad accounts in a BV, prepaid from the wallet, each campaign approved; it replaces the earlier "Google Ads / Meta ads in the founder's own account" rows.
- **Not now:** phone and voice, WhatsApp, affiliates, A/B tests, image and video generation for posts.
- **From the Polsia comparison** ([polsia-comparison.md](polsia-comparison.md), Jan, 6 Dec 2026): cold outreach as a recipe on the platform's caps; Google Business Profile API access applied for now, built later; every post approved, no autopilot; no media generation for now (store review risk and cost).

## How we score

- **Value 1–10:** how hard it pushes a wall (traffic, getting paid, delivering) × how many first-time founders need it × whether it makes a sign-up or sale more likely in the first 2 weeks. Enablers get credit for what they unlock.
- **Days:** one PR with tests and review, at our current pace. **Lines:** new code + tests + skill text, rough.
- **Friction:** 1.0 first-party; 0.9 OAuth to an account the founder already has (social); 0.5 the founder signs up elsewhere; 0.3 sign-up plus business verification, billing or weeks of review.
- **Score = value × friction / days.** Risk is shown apart: a high risk delays a tool, it isn't a number.
- **Recipes** keep their value, but cost a skill section, a template and an eval: a quarter to half a day. They go in batches, not by score.

## What we reuse

| Have | Reused by |
|---|---|
| AppGateway answers platform APIs in-process (Stripe proxy, images API, `image-transform.ts`: 217 lines) | email, AI, PDF for apps: one handler each |
| Resend, company addresses, daily caps (`mail.ts`), own mail domain | app email, lists |
| Stripe Connect proxy: checkout, payment links, invoices, webhooks to apps, live approval | downloads, booking, invoices, shop |
| Worker Loader apps, Durable Objects with SQLite, crons, `env.FILES` (R2), `fileLink` | every recipe |
| `handleSignup` + `signups.ref`; analytics with `?ref=` sources and form counts | waitlist, funnel, list |
| Cards + `pendingApprovals`; one-time links (`uploadSecretLink`); OAuth + PKCE state rows (`domain-cloudflare.ts`) | approve-to-post, social connect |
| Routine triggers (sign-up, payment, email, error) | follow-ups, support |
| `env.AI` (Workers AI) in the worker; our Google OAuth client (Better Auth) | AI in apps, app login |

## All candidates

Kind: **P** platform, with the tests it meets (1 our account, 2 shared risk, 3 money or public, 4 infrastructure). **R** recipe (skill + template + eval). **X** needs the founder's account elsewhere. Walls: T traffic, P paid, D delivering.

### Done

| Tool | Kind | Wall | What shipped | PR |
|---|---|---|---|---|
| **Launch kit**: share links per network with `?ref=`, a directory list, a launch-day checklist | R | T | `shareLinks`, the launch skill | #168 |
| **Legal pages**: terms, privacy, refund, imprint | R | P | Templates in the launch skill | #168 |
| **Invoices and quotes** | R (on Stripe: P 1, 3) | P | Stripe invoices and quotes through the proxy, a skill section | #168 |
| **Digital downloads**: paid → expiring link, licence keys, withdrawal waiver | R | P, D | A tested shop recipe; `copyFile` into a live app's files | #169 |
| **Email from apps**: from the company's address, caps by plan, auto-pause on bounces | P 1, 2 | D | Resend through the app gateway, a circuit breaker | #170 |
| **Booking + paid bookings** | R | P | The add-booking skill and its tested template | #171 |
| **Social posting I**: LinkedIn, X, Bluesky | P 1, 2, 3 | T | Connect once, approve-to-post cards | #172 |
| **AI in apps**: text models and embeddings | P 1 | D | `env.AI`, metered against the budget | #173 |
| **Screenshots and PDFs** | P 4 | D | `env.BROWSER`, `screenshotPage` | #173 |
| **Funnel by source**: visitors → sign-ups → paid per `?ref=` | P 4 | T | Per store and source, on `/admin/metrics` | #161 |
| **SEO basics**: robots, sitemap, noindex, canonical, IndexNow, page check | P 4 | T | Edge files for every app | #187, #189 |
| **Newsletter / list**: double opt-in, Turnstile, `sendToList` | P 1, 2, 3 | T→P | Live (migration 0059 applied) | #190 |
| **Social posting II, partly**: Threads, TikTok (sandbox), Mastodon, Telegram, Discord live; Instagram, Facebook Pages, LinkedIn pages, YouTube, Reddit, Pinterest coded, waiting on approvals or keys | P 1, 2, 3 | T | One connect and post flow per network | #178, #181, #186, #191 |
| **Scheduled posts**, threads, `listPosts`, `deletePost`, numbers per post | P 3, 4 | T | Scheduled cards, frozen at approval | #192 |

### Platform: to build

Sorted by score. In progress first.

| Tool | Kind | Wall | Who, and the 2-week effect | Days / lines | Cost and risk | What we hold | Value | Fric. | Score |
|---|---|---|---|---|---|---|---|---|---|
| **Paid ads, first-party** (Jan, 7 Dec 2026: top priority; [ads.md](ads.md)): the founder's AI proposes a campaign, Firmkit checks it (banned categories, political ads), the founder approves the card, Firmkit runs it on **our own ad accounts** in a BV (one per founder company), paid in advance from the wallet; caps, kill switch, monthly report with network cost and our fee apart. Snapchat and Reddit first, then Meta and TikTok, then Google, Microsoft, LinkedIn | P 1, 2, 3 | T | Every founder with a budget: traffic in days, the fastest way to a first sale | Core ~1–2 weeks; adapters 1–3 weeks each | Moves money (prepaid, cleared funds only, refunds of unused balance), shared risk (one bad advertiser can taint our ad accounts), co-publisher liability, DSA and VAT; weeks to months of network approvals | Our ad accounts and Business portfolios in the BV; the networks' API access | 9 | 1 | Top priority |
| **AI in apps 2.0**: speech-to-text and image understanding (Workers AI); read aloud behind a flag (EU AI Act marking first); Claude, GPT and Gemini through AI Gateway with Unified Billing behind a flag (not OpenRouter or fal: their terms forbid reselling API access). Still open: a vector index per app | P 1 | D | AI products past a few thousand passages; transcription; receipts and photos | In progress ([#199](https://github.com/janwilmake/openpolsia/pull/199)) | At cost, capped against the budget | AI providers | — | 1 | In progress |
| **Team accounts for social**: several accounts per network, colleagues connect by invite, a colleague's post waits for their yes by email | P 1, 2, 3 | T | Teams and companies with a page plus a founder profile | In progress ([#196](https://github.com/janwilmake/openpolsia/pull/196)) | Caps per account and per company; tokens revoked per account | Our social apps | — | 0.9 | In progress |
| **VAT (Stripe Tax)**: automatic tax in checkout, registrations on the connected account, an OSS card | P 1, 3 | P | EU digital sellers; compliance, not sales | 1 / 200 | Stripe Tax fee per payment; registering stays the founder's step | Stripe (have) | 3 | 1 | 3 |
| **Sign in with Google for apps**: a login broker on our Google client; the runtime checks a signed token | P 1 | D | SaaS apps; magic links cover most first | 1.5 / 400 | Consent screen says Firmkit, not the company; non-sensitive scopes | Google OAuth client (have) | 4 | 1 | In review (PR, 7 Dec) |
| **Social posting II, the rest**: Instagram, Facebook Pages, LinkedIn pages, YouTube, Reddit, Pinterest; TikTok public posts | P 1, 2, 3 | T | B2C | Code merged; weeks of review | Meta app review; TikTok posts stay private until audited; Instagram needs a business or creator account | Our Meta, LinkedIn, Google, Reddit, Pinterest and TikTok apps | 6 | 0.9 | 1.8 |
| **Domain purchase**: Cloudflare Registrar API (beta) on our account, the founder the registrant; Cloudflare's price + $3 a year by Checkout before we register (refund at once on failure); auto-connected to the website, mail records on `setupMailDomain`; renewals charged 35 days before expiry, auto-renew off when that fails; transfer-out by request (owner sends the code); behind `DOMAIN_SALES`, no new tool (`checkDomain` name) | P 1, 3 | T, P | Most, not in week 1: trust and deliverability | In progress (PR, needs security review) | Money, renewals, chargebacks, registrar terms for reselling (ask Cloudflare); VAT on the resale open. No purchase link on ChatGPT | Cloudflare Registrar | 6 | 1 | In progress |
| **Print-on-demand** (Printful or Gelato under our account) | P 1, 3 | D | Physical, no stock | 3 / 700 | Orders paid from company credits (not built) | Printful account | 3 | 1 | 1 |
| **Affiliate program**: tracking is a recipe (`?ref=`); paying affiliates is money out | P 3 | T | Few | 3 / 600 | Payout compliance | — | 2 | 1 | <0.7 |
| **Phone / voice** | P 1, 2, 3 | D | Local services | 10+ / 1,500 | Twilio ISV, KYC per country, per-minute cost, AI disclosure; high review risk | Twilio | 3 | 1 | 0.3 |

### Recipes: to build

A skill section, a tested template, an eval. Sorted by batch, then value.

| Tool | Wall | Who, and the 2-week effect | Built on | Value | Days | Batch |
|---|---|---|---|---|---|---|
| **Landing page design + visual QA** (matches Polsia's "Better Landing Page Design", 15 Oct 2026): a design direction picked from the idea (editorial, bold product, warm local, minimal SaaS, playful), a small starting page with CSS motion that respects reduced motion, and `screenshotPage` on desktop and phone before every promote, at most 3 rounds of fixes | T | Every new founder: the first page looks made for them, not generic | `screenshotPage`, the sign-up recipe | 5 | 0.25 | In review (#214) |
| **Support**: contact form → the company inbox (routed by topic, answered with `draftReply`); an AI chat widget that answers only from the site | D | Once there are customers | Inbound email, email from apps, AI in apps, the email trigger | 3 | 0.5 | A: done (#288, skill add-support): the founder's email by topic with Reply-To the customer, not the company inbox (app email to its own address counts as automated mail there) |
| **Waitlist with referrals**: a code per sign-up, "move up the list", share links | T | Pre-launch; rarely viral at small scale | Database, email from apps, `?ref=` | 3 | 0.5 | A: done (#285, grow waitlist.md), with launch invites by cron |
| **Short links + QR**: `<site>/go/<code>` with `?ref=`, QR as SVG; only to the company's own pages (no open redirect) | T | Local, print, podcasts | Database, `?ref=` | 3 | 0.25 | A: done (#278, grow short-links.md): the go app's address or go.<domain>, not a /go path on the site |
| **Forms and surveys**: a Turnstile helper and a survey template | T | Some | `handleSignup`, form counts, Turnstile (from the newsletter) | 2 | 0.25 | A: done (#282, grow survey.md); no Turnstile for apps yet (platform), a hidden field and limits |
| **Customer list (CRM views)**: an admin page in the app over its sign-ups and Stripe customers, with source, last contact, notes | P | B2B and services follow-up | Database, Stripe proxy, `?ref=` | 4 | 0.75 | B: done (grow customers.md, the app "customers"): Stripe buyers by an hourly cron, sign-ups imported by `runAppScript` (apps can't read each other's databases), a Due view, CSV, a Monday email, Forget |
| **Shop**: catalogue, cart, checkout, orders table, order email, shipping options | P | Physical sellers (few, no stock tools) | Stripe proxy, the downloads recipe, email from apps | 3 | 0.5 | B: done (launch shop.md, the app "shop"): the founder's own goods only, prices from config, stock held during Checkout (freed on the way back), bank payments, order and shipped emails with the withdrawal text, an orders page; reviewed |
| **Bookkeeping pack**: monthly CSV and PDFs from Stripe for the accountant, by cron | P | Everyone with sales; not in week 1 | Stripe proxy, `env.BROWSER`, crons, email from apps | 3 | 0.5 | B: done (skill bookkeeping, the app "books"): Stripe's balance transactions nightly, expenses the founder adds, a month page, a VAT overview per quarter (not tax advice, said everywhere), the CSV by email on the 1st; no PDFs (the CSV and the pages instead) |
| **Brand kit**: Claude-drawn SVG logo, palette, favicon, OG image | D | Everyone; small effect on sales | Files, screenshots (no AI image generation: directory) | 2 | 0.25 | B: done (start-my-business brand-kit.md, the app "brand"): Claude-drawn SVG icon and logo, four colors with WCAG contrast on a brand page, og.png and icon.png rendered once by env.BROWSER and kept in env.FILES; the site links them |
| **Cold outreach: done (#218)** (Polsia's "Cold Outreach"; Jan, 6 Dec 2026: yes): recipe + platform caps. The founder's own AI finds business prospects with its own web search and writes each email (grow skill, Outreach). The platform finds first contacts by itself (`sendMail` `outreach: true` too): 20 a day per company (`OUTREACH_DAILY_LIMIT`), one per address in 30 days, never after a no, bounce or complaint (the company's list and a platform-wide one), an opt-out line and link it adds, replies tagged in the inbox, a "no" reply suppresses, the guard pauses a company's outreach on bounces or a complaint | T, P | B2B and services: the first conversations | `sendMail` and the platform's daily caps, inbound email, the Resend webhook, cards | 5 | 0.5 | Done |
| **CMS**: blocks in the site's database, edited at /admin after a magic-link login | T | Agencies, local businesses: the client edits hours, menus, prices | Database, files, email from apps | 4 | 0.5 | D: in review (#231) |
| **Review links**: a comment-and-approve box on the preview (secret link, no account), emailed to the founder | D | Agencies, designers | Previews, database, email from apps | 3 | 0.25 | D: in review (#231) |
| **Proposals with click-to-sign**: a simple electronic signature (typed name, time, IP hash, SHA-256 of the text), a copy to both, a deposit link | P | Freelancers, coaches, agencies | Database, email from apps, payment links | 4 | 0.5 | D: in review (#231) |
| **Monthly client report**: a scheduled task that reads the numbers and puts the email in the founder's approvals | D | Agencies | `getAnalytics`, `listPosts`, `stripeStatus`, cards | 3 | 0.25 | D: in review (#231) |
| **Customer portal**: magic-link login, the customer's orders, downloads, bookings and Stripe invoices, the billing portal | D | Shops, SaaS, coaches | Database, email from apps, Stripe proxy | 4 | 0.5 | D: in review (#231) |
| **A/B tests**: a split in the app, variants in analytics | T | Nobody in 2 weeks: too few visitors | Analytics | 1 | 0.5 | Later |
| **Webhooks / integrations** (Zapier, n8n) | — | Rarely: Claude builds the integration in the app instead | Routine triggers, outgoing fetch | 1 | 0.25 | Later |

### Needs the founder's account elsewhere

| Tool | Kind | Wall | Who, and the 2-week effect | Days / lines | Cost and risk | What we hold | Value | Fric. | Score |
|---|---|---|---|---|---|---|---|---|---|
| **Marketplace kit**: Etsy, bol.com, Amazon, Gumroad listings drafted; the founder pastes them into their seller account | R, X | T, P | Digital and physical sellers | 1 / 150 | Seller accounts need ID checks | Nothing | 4 | 0.5 | 2 |
| **Google Business Profile**: kit now (profile text, photos, posts; the founder verifies the place). Then the API (Jan, 6 Dec 2026: apply for access now, build later): reviews and replies, posts, insights, turned into the weekly actions | R, X (API: P 1, 3) | T | Local businesses only | 0.5 / 100 kit; API 3 / 700 | Postcard or video verification; Google's API access request (weeks); replies to reviews speak in public, so cards | Google Business Profile API access (applied 6 Dec) | 3 | 0.3 | 1.8 |
| **Accounting sync** (Moneybird, Xero) | X | P | Some, later; the bookkeeping pack covers week 1 | 2 / 400 | OAuth per package | Partner apps | 2 | 0.5 | 0.5 |
| **Shipping** (Sendcloud) | X | D | Physical sellers | 2 / 400 | Carrier contracts | Partner app | 2 | 0.5 | 0.5 |
| **WhatsApp Business** (Twilio Tech Provider) | X (P 2) | T, D | EU local B2C | 4 / 900 + Meta verification | Meta sign-in and business verification per company | Twilio, Meta | 5 | 0.3 | 0.4 |
| **Banking for agents** (e.g. Natural): an account and cards per company; the agent pays hosting, ads and suppliers within limits the founder sets; ACH/wire in and out; revenue share on payments | X (P 3) | P, D | Founders who spend from day 1 (ads, suppliers); Stripe already covers money in | 4 / 900 | KYC and a legal entity per company, US rails (EU coverage unverified); money out needs strict limits and the founder's confirm | Partner (none yet; Natural reached out 6 Dec 2026) | 4 | 0.3 | 0.3 |

Reddit: AI-written posts are banned in many subreddits; posting is built (#191) but waits on API approval, and the launch kit keeps a share link. Calendar: part of booking (ICS), not a tool of its own.

## Top 10 (first ranking, 6 Dec)

All ten are done.

| # | Tool | Value | Days | Score | Wave | Status |
|---|---|---|---|---|---|---|
| 1 | Launch kit | 5 | 0.25 | 16 | 1 | Done (#168) |
| 2 | Legal pages | 6 | 0.5 | 12 | 1 | Done (#168) |
| 3 | Invoices and quotes | 5 | 0.5 | 10 | 1 | Done (#168) |
| 4 | Digital downloads | 7 | 1 | 7 | 3 | Done (#169) |
| 5 | AI in apps | 7 | 1 | 7 | 4 | Done (#173) |
| 6 | Email from apps | 9 | 1.5 | 6 | 2 | Done (#170) |
| 7 | Screenshots and PDFs | 6 | 1 | 6 | 5 | Done (#173) |
| 8 | Newsletter / list | 7 | 1.5 | 4.7 | 7 | Done (#190) |
| 9 | Social posting I (LinkedIn, X, Bluesky) | 9 | 2 | 4.1 | 6 | Done (#172) |
| 10 | SEO basics | 4 | 1 | 4 | 9 | Done (#187) |

Just outside, also done: booking (3.5, wave 8, #171).

## Waves

Platform items by score, then by what unlocks what. Recipes in batches: one PR per batch, a skill section, a template and an eval each. Each wave gets one post on @firmkit_ai.

| Wave | Kind | Days | Status | "Firmkit can now …" |
|---|---|---|---|---|
| **1.** Launch kit, legal pages, invoices and quotes | R | 1.25 | Done | … plan your launch, write your terms and privacy pages, and send invoices |
| **2.** Email from apps (receipts, magic-link login, confirmations) | P | 1.5 | Done | … let your apps send email. No email service to set up |
| **3.** Digital downloads | R | 1 | Done | … sell a PDF, template or course: paid, then a download link by email |
| **4.** AI in apps | P | 1 | Done | … build an AI product: your apps get AI models, no API key |
| **5.** Screenshots and PDFs | P | 1.5 | Done | … see your site, and make PDFs in your apps |
| **6.** Social posting I: LinkedIn, X, Bluesky | P | 2–3 | Done | … post to LinkedIn, X and Bluesky for you, after your yes |
| **7.** Newsletter: double opt-in, Turnstile, send to your list | P | 2 | Done | … launch to your list |
| **8.** Booking and paid bookings | R | 2 | Done | … sell 30-minute calls: booking page, payment, invites |
| **9.** SEO basics and funnel by source | P | 2 | Done | … tell you which channel brings buyers |
| **10.** Social posting II, scheduled posts | P | 2–3 | Partly: the rest waits on approvals | … post to Threads, Instagram, TikTok and more, when you choose |
| **11.** AI in apps 2.0 | P | — | In progress | … give your AI product more models |
| **12.** Team accounts for social | P | — | In progress (#196) | … post from your colleagues' accounts too, after their yes |
| **13.** Recipe batch A: support, waitlist with referrals, short links + QR, forms and surveys | R | 1.5 | Done (#278, #282, #285, #288) | … add a contact form that lands in your inbox, a chat widget, a waitlist and QR codes |
| **14.** Recipe batch B: customer list, shop, bookkeeping pack, brand kit | R | 2 | Done (#299, #300, #301, #302) | … see your customers in one list, sell products, send your accountant the month |
| **15.** VAT (Stripe Tax) | P | 1 | | … charge the right VAT across the EU |
| **16.** Sign in with Google for apps | P | 1.5 | In review (PR, 7 Dec), with email links | … let your app's users sign in with Google |
| **17.** Domain purchase | P | 4 | In progress (behind `DOMAIN_SALES`) | … buy your domain here |

Recipe batch D (client work: CMS, review links, proposals, client report, customer portal) is in review (#231), ahead of A and B because the business types research (7 Dec) ranked it first.

After that: recipe batch C (cold outreach); print-on-demand; the marketplace and Google Business kits, then the Google Business Profile API once Google grants access; the rest at the founder's own accounts elsewhere.

## Start now (lead times)

- **Ads** ([ads.md](ads.md)): the BV first; Meta Business Verification and App Review for `ads_management`, TikTok Business Center and developer registration, Google Ads API Basic access, Microsoft's Aggregator role, LinkedIn's answer on managing many advertisers.
- **Meta**: app review for Threads and Instagram publishing (wave 10), business verification.
- **TikTok**: Content Posting API audit.
- **X**: developer app and a spend cap.
- **LinkedIn**: "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect" (self-serve); Community Management API for company pages (review).
- **Resend**: a sending subdomain for app email and lists, and the plan for the volume.
- **Cloudflare**: Browser Rendering and Turnstile on our account; ask about registering domains for customers (Registrar API).
- **Google**: Business Profile API access (Jan, applying 6 Dec 2026).
