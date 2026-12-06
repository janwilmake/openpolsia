# Tools ROI: what to build next

6 December 2026. Which new tools give a founder the most per line of code, given what Firmkit already has (`src/tools/`, `src/mcp-*.ts`, the six skills). The goal, in Jan's words: "starting a company is hard because of the forest of tools to learn; one Google login and a connection to your Claude gives you access to all tools you need."

The rule: **first-party first.** The founder signs in with Google once. Tools that need a sign-up elsewhere (ads, WhatsApp, accounting, shipping, marketplaces) are still candidates, but score lower: every extra account is friction. Connecting the founder's own social accounts by OAuth is the accepted exception (we post for them).

## Summary

- **Two kinds of tools.** *Primitives* need our accounts (email sending, AI, a browser, social apps, a registrar). Only we can add them, and each unlocks many apps. *Recipes* Claude can already build on the app platform (downloads, booking, legal pages, invoices, waitlist). A recipe costs a skill page and a tested template: no new platform risk, and just as announceable.
- **Cheapest wins are recipes:** a launch kit, legal pages, invoices and quotes. Half a day each.
- **The primitive that unlocks most: email from apps.** Downloads, bookings, logins, lists and confirmations all wait on it.
- **The biggest wall is traffic**, and the biggest single tool is **social posting** (LinkedIn, X, Bluesky first). It costs more lines (OAuth per network), so it ranks 9th per line, but it's wave 6. Start the Meta and TikTok reviews now: they take weeks.
- After 8 waves, all five demo companies of `distribution-plan.md` (newsletter, waitlist SaaS, paid booking, digital download, local service) can be built end to end.
- **Not now:** phone and voice, ads, WhatsApp, affiliates, A/B tests. Domain purchase is worth it but takes 4+ days and handles money: after the waves.

## How we score

- **Value 1–10:** how hard it pushes a wall (traffic, getting paid, delivering) × how many first-time founders need it × whether it makes a sign-up or sale more likely in the first 2 weeks. Enablers get credit for what they unlock.
- **Days:** one PR with tests and review, at our current pace. **Lines:** new code + tests + skill text, rough.
- **Friction:** 1.0 first-party; 0.9 OAuth to an account the founder already has (social); 0.5 the founder signs up elsewhere; 0.3 sign-up plus business verification, billing or weeks of review.
- **Score = value × friction / days.** Risk is shown apart: a high risk delays a tool, it isn't a number.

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

Kind: **P** primitive (needs our account), **R** recipe (skill + template), **X** needs the founder's account elsewhere. Walls: T traffic, P paid, D delivering.

| Tool | Kind | Wall | Who, and the 2-week effect | Days / lines | Cost and risk | What we hold | Value | Fric. | Score |
|---|---|---|---|---|---|---|---|---|---|
| **Launch kit**: one-click share links per network with `?ref=`, a directory list (Product Hunt, BetaList, Indie Hackers, Show HN, niche ones), a launch-day checklist | R | T | Everyone, week 1 | 0.25 / 120 | None; the founder posts. Some directories need an account | Nothing | 5 | 0.8 | **16** |
| **Legal pages**: terms, privacy, refund, imprint, from facts we know (processors: Firmkit, Cloudflare, Stripe, Resend; no cookies) | R | P | Everyone: Stripe's review wants terms, refund and contact; GDPR for sign-up forms | 0.5 / 200 | "A template, not legal advice" line | Nothing | 6 | 1 | **12** |
| **Invoices and quotes**: Stripe invoices (hosted page, PDF, Stripe emails it) are in the proxy; add `quotes`, a skill section | R | P | Services and B2B (~40%): the first sale is often an invoice | 0.5 / 150 | Live writes already wait for the founder's confirm | Stripe (have) | 5 | 1 | **10** |
| **Digital downloads**: paid → expiring signed link from `env.FILES` on the thank-you page and by email; licence keys; EU withdrawal-waiver checkbox | R+P | P, D | Digital sellers: the most common first product | 1 / 300 | Low | Stripe, R2 (have) | 7 | 1 | **7** |
| **AI in apps**: text models, embeddings, speech-to-text, read aloud, image understanding (Workers AI, done); frontier models through AI Gateway with Unified Billing behind a flag (not OpenRouter or fal: their terms forbid reselling API access); model allowlist; metered into the budget at cost | P | D | AI products (many 2026 ideas), chat with docs, AI-delivered products | 1 / 300 | At cost, capped. No image generation: Claude's directory refused `generateImage` | Workers AI (have) | 7 | 1 | **7** |
| **Email from apps**: from the company's address, one recipient per call, its own daily cap by plan, stored in the email table; bounces and complaints pause the app. Recipes: receipts, magic-link login, confirmations | P | D (enabler) | Every app with users or orders | 1.5 / 450 | Sender reputation: caps, auto-pause, a separate sending subdomain | Resend (have) | 9 | 1 | **6** |
| **Screenshots and PDFs**: `screenshotApp` (phone and desktop) so Claude sees what it built in chat clients without a browser; PDF from HTML for apps; OG images | P | D | Everyone: better first pages, fewer broken layouts | 1 / 250 | Per browser-second, capped | Browser Rendering (same Cloudflare account) | 6 | 1 | **6** |
| **Newsletter / list**: double opt-in, Turnstile on forms, `sendToList` (the founder confirms count and subject), unsubscribe link and header, suppression (Resend audiences) | P | T→P | Every pre-launch ("launch to your list" at ~20 sign-ups); newsletter businesses | 1.5 / 450 | Highest reputation risk: opt-in only, no imported lists, complaint auto-pause | Resend, Turnstile | 7 | 1 | **4.7** |
| **Social posting I**: LinkedIn, X, Bluesky. Connect once, approve-to-post card or a yes in chat, returns the post link, adds `?ref=` | P | T | Everyone, daily, from day 1 | 2 / 800 | X API is paid per use (pricing unverified; cap per company). Post caps; directory review wants the user's explicit yes per post | Our LinkedIn app (Share on LinkedIn, self-serve), X developer app; Bluesky needs none (app password by one-time link) | 9 | 0.9 | **4.1** |
| **SEO basics**: sitemap, robots, canonical, IndexNow on promote (Bing, Copilot), noindex for previews and inactive companies, title/description/OG check in `testApp` | P | T | Everyone; slow (days for Bing, weeks for Google). Protects the shared domain | 1 / 300 | Low | IndexNow needs no account | 4 | 1 | **4** |
| **Funnel by source**: visitors → sign-ups → checkouts → paid per `?ref=` in `overview` and `getAnalytics` | P | T | Everyone with traffic: which channel sells | 1 / 300 | Low | Have | 4 | 1 | **4** |
| **Waitlist with referrals**: a code per sign-up, "move up the list", share links | R | T | Pre-launch; rarely viral at small scale | 0.75 / 250 | Low (after app email) | Have | 3 | 1 | **4** |
| **Short links + QR**: `<site>/go/<code>` with `?ref=`, QR as SVG | P | T | Local, print, podcasts | 0.75 / 250 | Only to the company's own apps (no open redirect) | Have | 3 | 1 | **4** |
| **Brand kit**: Claude-drawn SVG logo, palette, favicon, OG image | R | D | Everyone; small effect on sales | 0.5 / 120 | No AI image generation (directory) | Have | 2 | 1 | **4** |
| **Forms and surveys**: exist (`handleSignup`, form counts); add a Turnstile helper and a survey recipe | R | T | Some | 0.5 / 150 | Low | Turnstile | 2 | 1 | **4** |
| **Support**: inbox, `draftReply`, answer-email and the email trigger exist; add contact form → inbox, an AI chat widget (after AI in apps) | R | D | Once there are customers | 0.75 / 250 | AI answers only from the site | Have | 3 | 1 | **4** |
| **Booking + paid bookings**: slots, time zones, deposit or full payment, ICS invite by app email, busy times from a secret iCal link, reminders by cron | R | P | Services (~1/3): the fastest first revenue for them | 2 / 700 | Low | Have (after app email) | 7 | 1 | 3.5 |
| **Bookkeeping pack**: monthly CSV and PDFs from Stripe for the accountant | R | P | Everyone with sales; not in week 1 | 1 / 250 | Low | Stripe (have) | 3 | 1 | 3 |
| **Shop**: catalogue, cart, checkout, orders table, order email, shipping options | R | P | Physical sellers (few, no stock tools) | 1 / 350 | Low | Stripe (have) | 3 | 1 | 3 |
| **VAT (Stripe Tax)**: automatic tax in checkout, registrations on the connected account, an OSS card | P | P | EU digital sellers; compliance, not sales | 1 / 200 | Stripe Tax fee per payment; registering stays the founder's step | Stripe (have) | 3 | 1 | 3 |
| **Customer list (CRM)**: sign-ups of all apps, Stripe customers and correspondents in one list, with source, last contact, notes | P | P | B2B and services follow-up | 1.5 / 400 | Low | Have | 4 | 1 | 2.7 |
| **Sign in with Google for apps**: a login broker on our Google client; the runtime checks a signed token | P | D | SaaS apps; magic links cover most first | 1.5 / 400 | Consent screen says Firmkit, not the company; non-sensitive scopes | Google OAuth client (have) | 4 | 1 | 2.7 |
| **Marketplace kit**: Etsy, bol.com, Amazon, Gumroad listings drafted; the founder pastes them into their seller account | R+X | T, P | Digital and physical sellers | 1 / 150 | Seller accounts need ID checks | Nothing | 4 | 0.5 | 2 |
| **Google Business Profile kit**: profile text, photos, posts; the founder verifies the place | R+X | T | Local businesses only | 0.5 / 100 | Postcard or video verification | Nothing | 3 | 0.3 | 1.8 |
| **Social posting II**: Threads, Instagram, Facebook Page, then TikTok | P | T | B2C | 3 / 900 + weeks of review | Meta app review; TikTok posts stay private until audited; Instagram needs a business or creator account | Our Meta and TikTok apps | 6 | 0.9 | 1.8 |
| **Domain purchase**: Cloudflare Registrar API (beta); the founder pays at cost by Checkout on our account and is the registrant; auto `setupDomain` and mail domain; renewals, transfer-out | P | T, P | Most, not in week 1: trust and deliverability | 4 / 1,000 | Money, renewals, chargebacks, registrar terms for reselling (ask Cloudflare). Hidden on ChatGPT like other money tools | Cloudflare Registrar | 6 | 1 | 1.5 |
| **Print-on-demand** (Printful or Gelato under our account) | P | D | Physical, no stock | 3 / 700 | Orders paid from company credits (not built) | Printful account | 3 | 1 | 1 |
| **A/B tests**: a split at the edge, variants in analytics | P | T | Nobody in 2 weeks: too few visitors | 1.5 / 350 | Low | Have | 1 | 1 | 0.7 |
| **Accounting sync** (Moneybird, Xero) | X | P | Some, later; the bookkeeping pack covers week 1 | 2 / 400 | OAuth per package | Partner apps | 2 | 0.5 | 0.5 |
| **Shipping** (Sendcloud) | X | D | Physical sellers | 2 / 400 | Carrier contracts | Partner app | 2 | 0.5 | 0.5 |
| **Webhooks / integrations** (Zapier, n8n) | P | — | Rarely: Claude builds the integration instead | 1 / 200 | Low | Have (routine triggers) | 1 | 0.5 | 0.5 |
| **Google Ads** in the founder's own account, linked to our manager account | X | T | Paid traffic, fast; needs budget | 4 / 900 | Spends money; caps and kill switch; our developer token needs weeks of approval | Manager account | 6 | 0.3 | 0.45 |
| **WhatsApp Business** (Twilio Tech Provider) | X | T, D | EU local B2C | 4 / 900 + Meta verification | Meta sign-in and business verification per company | Twilio, Meta | 5 | 0.3 | 0.4 |
| **Meta ads** | X | T | B2C with budget | 5 / 1,000 | App review, business verification, spend | Meta app | 5 | 0.3 | 0.3 |
| **Affiliate program** | P | T | Few; tracking is easy, paying affiliates is money out | 3 / 600 | Payout compliance | — | 2 | 1 | <0.7 |
| **Banking for agents** (e.g. Natural): an account and cards per company; the agent pays hosting, ads and suppliers within limits the founder sets; ACH/wire in and out; revenue share on payments | X | P, D | Founders who spend from day 1 (ads, suppliers); Stripe already covers money in | 4 / 900 | KYC and a legal entity per company, US rails (EU coverage unverified); money out needs strict limits and the founder's confirm | Partner (none yet; Natural reached out 6 Dec 2026) | 4 | 0.3 | 0.3 |
| **Phone / voice** | P | D | Local services | 10+ / 1,500 | Twilio ISV, KYC per country, per-minute cost, AI disclosure; high review risk | Twilio | 3 | 1 | 0.3 |

Reddit: AI-written posts are banned in many subreddits and new API apps need approval (unverified). It stays a share link in the launch kit. Calendar: part of booking (ICS), not a tool of its own.

## Top 10

| # | Tool | Value | Days | Score | Wave |
|---|---|---|---|---|---|
| 1 | Launch kit | 5 | 0.25 | 16 | 1 |
| 2 | Legal pages | 6 | 0.5 | 12 | 1 |
| 3 | Invoices and quotes | 5 | 0.5 | 10 | 1 |
| 4 | Digital downloads | 7 | 1 | 7 | 3 |
| 5 | AI in apps | 7 | 1 | 7 | 4 |
| 6 | Email from apps | 9 | 1.5 | 6 | 2 |
| 7 | Screenshots and PDFs | 6 | 1 | 6 | 5 |
| 8 | Newsletter / list | 7 | 1.5 | 4.7 | 7 |
| 9 | Social posting I (LinkedIn, X, Bluesky) | 9 | 2 | 4.1 | 6 |
| 10 | SEO basics | 4 | 1 | 4 | 9 |

Just outside: booking (3.5), the highest value for service founders: it gets wave 8 anyway.

## Waves: the next 6 weeks

Order by score, then by what unlocks what (app email before downloads, booking and the list). Each wave is one PR (or two), ships in 1–3 days, gets an eval for its skill, and one post on @firmkit_ai.

| Week | Wave | Days | "Firmkit can now …" |
|---|---|---|---|
| 1 | **1.** Launch kit, legal pages, invoices and quotes | 1.25 | … plan your launch, write your terms and privacy pages, and send invoices |
| 1 | **2.** Email from apps (receipts, magic-link login, confirmations) | 1.5 | … let your apps send email. No email service to set up |
| 2 | **3.** Digital downloads | 1 | … sell a PDF, template or course: paid, then a download link by email |
| 2 | **4.** AI in apps | 1 | … build an AI product: your apps get AI models, no API key |
| 2–3 | **5.** Screenshots and PDFs (+ brand kit, OG images) | 1.5 | … see your site, and make PDFs in your apps |
| 3 | **6.** Social posting I: LinkedIn, X, Bluesky | 2–3 | … post to LinkedIn, X and Bluesky for you, after your yes |
| 4 | **7.** Newsletter: double opt-in, Turnstile, send to your list (+ waitlist referrals) | 2 | … launch to your list |
| 4–5 | **8.** Booking and paid bookings | 2 | … sell 30-minute calls: booking page, payment, invites |
| 5 | **9.** SEO basics and funnel by source | 2 | … tell you which channel brings buyers |
| 6 | **10.** Social posting II: Threads, Instagram (TikTok once audited) | 2–3 | … post to Threads and Instagram too |

About 17–19 working days. After that: domain purchase, the customer list, Google login for apps, VAT, short links and QR, the marketplace and Google Business kits.

## Start now (lead times)

- **Meta**: app review for Threads and Instagram publishing (wave 10), business verification.
- **TikTok**: Content Posting API audit.
- **X**: developer app and a spend cap.
- **LinkedIn**: "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect" (self-serve); Community Management API for company pages (review).
- **Resend**: a sending subdomain for app email and lists, and the plan for the volume.
- **Cloudflare**: Browser Rendering and Turnstile on our account; ask about registering domains for customers (Registrar API).
