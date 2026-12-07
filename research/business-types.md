# Business types: could they run their whole business through Firmkit?

7 December 2026. For each kind of business: does Firmkit cover it today, what's missing, and what would unlock it. Firmkit's side is from the code and the docs on the same day ([README](../README.md), [ROADMAP](../ROADMAP.md), [tools-roi.md](tools-roi.md), [ads.md](ads.md), [polsia-comparison.md](polsia-comparison.md), `src/platform/pages/capabilities.ts`, `skills/`). The founder's AI lives in an MCP client, so a gap doesn't have to stop anyone: we say early which part Firmkit doesn't cover and name a companion MCP server or tool for it ("Use meanwhile", [Companion tools](#companion-tools)).

## Legend

- 🟢 runs on Firmkit today. 🟡 runs, with gaps the founder works around. 🔴 big gaps: Firmkit is one tool of several.
- **[P] Platform**: needs our account, infrastructure, money or shared risk ([README](../README.md#platform-or-recipe)).
- **[R] Recipe**: the founder's AI builds it from our primitives (database, files, email from apps, AI in apps, crons, Stripe, `?ref`), with a skill section, a template and an eval.
- **[X] Elsewhere**: needs the founder's own account at another service. A candidate at lower priority, never out (first-party first).
- Effort: **S** about a day or a recipe batch; **M** one to two weeks; **L** weeks plus outside approvals.

## What Firmkit does today

| Area | Live | In progress or waiting | Not there |
|---|---|---|---|
| Site and apps | Build, preview (secret, noindexed link), test, live, rollback; database, files, crons, scripts; AI models (frontier at +5%), PDFs and screenshots; SEO basics; cookie-free analytics by `?ref`; Git repo per company | | Google login for apps, Turnstile for apps, queues, vector index, video and audio rooms, document processing, EU residency |
| Money | Stripe account per company: checkout, payment links, subscriptions, usage meters, billing portal, invoices and quotes, coupons; test mode; live writes wait for a click. A fee on sales (below) | VAT through Stripe Tax (queued) | Connect payouts to the founder's own sellers, in-person payments (Terminal) |
| Selling | Digital downloads (licence keys, withdrawal waiver), booking with paid bookings and iCal busy times | Shop recipe (batch B) | Shipping labels, stock sync, print-on-demand |
| Email | Company inbox and replies, own domain, 20 sends a day; email from apps (500 a day); newsletter (double opt-in, no imports, first send ≤ 500); cold outreach (20 first contacts a day) | Several mail domains (#213) | Sequences to subscribers, SMS, WhatsApp, phone |
| Social and ads | Posting (approved cards, scheduled): LinkedIn profile, X, Bluesky, Threads, Mastodon, Telegram, Discord; colleagues' accounts by invite | Instagram, Facebook Pages (Meta block), TikTok (private until review), YouTube, Pinterest, LinkedIn pages; first-party ads (top priority); Google Business Profile (access applied) | Image and video generation (decided: not now) |
| Domains | Connect any domain, apps on subdomains, mail on it | Buying domains (behind `DOMAIN_SALES`) | |
| Running it | Approval cards, weekly review, routines on a schedule or an event, company documents | | Team seats and roles, ownership transfer, agency pricing, white label |

Fee on sales: tiered today (20% of the first €100 a month, down to 5% above €10,000); a flat 10% (min €0.30) is coming in [#221](https://github.com/janwilmake/openpolsia/pull/221). No fit or ranking below depends on the fee.

## 1. Agencies

An agency runs many companies, one per client, so it hits the account model first: one owner per company, $50 per company, a company per session, Firmkit's name on the links clients see.

### Agency gaps

| Gap | Today | Kind | Unlock | Use meanwhile |
|---|---|---|---|---|
| **CMS**: the client edits text, prices, menus without an AI | Content is in the app's files; only the AI changes it | R (S) | A CMS template: editable blocks in the app's database, an editor page behind a magic-link login | Webflow, WordPress.com |
| **Review links**: the client sees a preview and approves | Previews are secret, noindexed links anyone can open; no comments or approve button | R (S) | A comment-and-approve bar on previews that writes to the app and mails the agency | ClickUp, Asana |
| **Handover**: give the company to the client | Not built. The `move` checks are the move to Claude (MCP only), not a transfer. One owner per company (`company.user_id`); the Stripe account is in the owner's name. Code can leave through the repo clone link | P (M) | Ownership transfer (multiplayer step 1), a new Stripe account for the new owner, billing moves with it | Repo clone link; the client's own host |
| **White label** | Own domain for sites and mail, Stripe Checkout branding. Confirm links, unsubscribe pages, connector and consent screens say OpenPolsia or Firmkit | P (M) | A brand per agency (`src/brand.ts` already serves two) | — |
| **Agency pricing** | $50 per company: 20 clients cost $1,000 a month | P (S, a decision) | An agency plan (for example 20 small clients at $20) | — |
| **Client report**, monthly | The numbers exist (`getAnalytics`, `listPosts`, `stripeStatus`); no report | R (S) | A routine per client: numbers → PDF (`env.BROWSER`) → email | PostHog, Plausible |
| **Client tools** (GA4, Search Console, CRM, their Meta) | Apps can call any API with a key stored by `uploadSecretLink`; nothing by OAuth | R for keys; P for OAuth (our apps) | API-key recipe; Search Console OAuth on our Google client | The vendor's own MCP ([table](#companion-tools)) |
| **Content calendar** | Scheduled posts, a week approved in one sitting; a client approves posts on their own account by email (`inviteSocial`) | P (S) | A calendar view across networks in the overview MCP app | Buffer, Metricool |
| **Client ad accounts** | First-party ads run on our accounts (in progress); clients' existing accounts are "Not doing" | P (L), by design | First-party ads for new advertisers | Meta Ads, TikTok Ads |
| **Sequences** (drip after sign-up or purchase) | Transactional email from apps; newsletter sends one at a time | R for transactional; P for marketing to a list (consent, caps) | A sequence recipe on crons; sequences in the newsletter | Kit, Brevo |
| **Rank tracking**, keywords | Sitemaps, IndexNow, page check; no keyword or ranking data | P (M) | A keyword and SERP data API on our account, paid from the wallet; Search Console connect | DataForSEO, Semrush |
| **Proposals and e-signatures** | Stripe quotes and invoices (launch skill) | R (S); qualified signatures X | A proposal page or PDF with click-to-sign (typed name, time, a hash of the PDF, a copy by email) | Docusign, PandaDoc |
| **Team seats and roles** | Colleagues only connect their own social accounts | P (M) | Multiplayer v1 (members, roles, attribution, approval rights) | ClickUp, Asana |

### Agency types

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Web design and development | 🟡 | CMS [R], handover [P], agency pricing [P], white label [P], seats [P] | CMS template + the agency pack (handover, pricing, white label) | Webflow, WordPress.com |
| AI and automation | 🟡 | Client tools by OAuth [P], queues and long jobs [P], vector index [P], document processing [P], handover [P] | Queues/Workflows, Vectorize, an API-key recipe | Vendors' own MCPs |
| Social media | 🟡 B2B, 🔴 B2C | Instagram, Facebook, TikTok, YouTube, Pinterest [P, waiting on reviews], LinkedIn pages [P, approval], image and video generation [P, not now], content calendar [P] | The networks' approvals; a calendar view | Buffer, Metricool, Canva, HeyGen, Runway |
| Performance and ads | 🔴 | Ads [P, in progress], client ad accounts [P, by design], pixels and conversions [P, with ads], client report [R] | First-party ads live on two networks | Meta Ads, TikTok Ads |
| Email marketing | 🔴 | List import [P, refused for now: shared reputation], sequences and segments [P], first send ≤ 500 [P] | Sequences, segments and a vetted import in the newsletter | Kit, Brevo |
| SEO and content | 🟡 | Rank tracking [P], Search Console [P], CMS [R], client report [R] | Keyword data on our account, Search Console connect | DataForSEO, Semrush |
| Branding and design | 🟡 | Image generation [P, not now], review links [R], proposals and e-signatures [R] | Brand kit recipe (SVG), review links | Canva, HeyGen, Runway |

## 2. Software, SaaS, indie hackers

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Micro-SaaS, B2C or B2B | 🟡 | Customer login [R now: magic link; P: Google login, queued], bot protection on forms [P], API keys for customers [R], docs and status page [R], their customers' team accounts [R] | Google login for apps (1.5 days), a SaaS starter template (login, plans, portal, keys) | — |
| AI product or wrapper | 🟢 | Vector index past a few thousand passages [P], long jobs [P] | Vectorize per app, Queues | — |
| Developer tool or API | 🟡 | API keys and rate limits [R], docs site [R], usage billing works (Stripe meters) | The SaaS starter template | — |
| B2B SaaS for larger customers | 🔴 | EU data residency [P], SSO [P], document processing [P], connecting to the customer's database [P] | App platform items 10, 13, 15 | — |
| Browser extension or mobile app | 🔴 | Store accounts and review [X]; the backend runs on Firmkit | — | — |

## 3. E-commerce and D2C

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Own products with stock | 🟡 | Shop: catalogue, cart, stock, returns [R, batch B]; shipping labels [X]; VAT [P]; Instagram, Facebook, TikTok [P, waiting]; ads [P]; product photos [P, not now] | Shop recipe, Stripe Tax, ads | Shopify, WooCommerce, Shippo, Sendcloud |
| Print-on-demand | 🔴 | Printful or Gelato orders under our account, paid from credits [P] | Print-on-demand integration | Shopify, WooCommerce |
| Dropshipping | 🔴 | Supplier and stock sync [X], depends on ads [P] | Ads, then a supplier recipe | Shopify, WooCommerce |
| Handmade, Etsy-style | 🟡 | Shop [R], marketplace listings [R: the agent drafts, the founder pastes] | Shop recipe, marketplace kit | Shopify, WooCommerce |
| Subscription box | 🟡 | Shipping each cycle [R + X labels]; subscriptions and address changes work (billing portal) | Shop recipe with subscriptions | Shippo, Sendcloud |
| Local food, pre-orders and delivery | 🟢 | Delivery slots and zones [R, from booking] | A pre-order variant of booking | — |

## 4. Digital products and creators

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Downloads (templates, e-books, presets, fonts) | 🟢 | VAT for EU consumers [P], marketplace listings [R] | Stripe Tax | — |
| Online courses | 🟡 | Customer login [R → P], video hosting and streaming [P], progress and certificates [R] | Google login, a course template, video hosting | Mux, Vimeo, Kajabi, Circle |
| Memberships and paid content | 🟡 | Customer login [R → P], gated pages [R] | Google login, a membership template | Kajabi, Circle |
| Newsletter creator (free and paid) | 🟡 | No list import, first send ≤ 500 [P], paid tier [R], referrals [R] | Paid-tier recipe; vetted import | Kit, Brevo |
| Paid community | 🟡 | Login and roles [R], Discord role on payment [R, the founder's bot key] | Community template | Kajabi, Circle |
| Sponsorships and media kit | 🟢 | — (media kit page, invoices) | — | — |
| Video creator (YouTube, TikTok) | 🔴 | YouTube and TikTok posting [P, waiting], editing and generation [P, not now] | The networks' approvals | Canva, HeyGen, Runway, Buffer, Metricool |

## 5. Local services

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Salon, barber | 🟡 | SMS or WhatsApp reminders [P], Google Business reviews [P, access applied], Instagram [P, waiting], several staff calendars [R], in-person payment [P; R today: QR to a payment link] | SMS reminders, Google Business, staff booking | Infobip, Bird, none official, Square, SumUp |
| Trades (plumber, electrician) | 🟡 | Google Business [P], local ads [P], phone [P, not now], job scheduling [R]; quotes and invoices work | Google Business, ads | none official, Meta Ads, TikTok Ads |
| Cleaning, home services | 🟡 | Recurring visits [R: booking + subscriptions], staff [P seats], SMS [P] | Recurring-booking recipe, seats, SMS | Infobip, Bird, Calendly, Cal.com |
| Fitness or yoga studio | 🟡 | Classes with capacity, class packs, check-in [R], member login [R → P], Instagram [P] | Class-booking template | Calendly, Cal.com |
| Photographer, wedding services | 🟢 | Client galleries [R: files + links], contract signing [R] | Gallery and e-sign recipes | Docusign, PandaDoc |
| Clinic, therapist | 🔴 | Health data rules and EU residency [P], SMS [P], patient records [X] | Out of scope until EU residency and a privacy kit | Calendly, Cal.com |

## 6. Professional services

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Coach, consultant | 🟢 | Video room [P], client portal [R], e-signatures [R] | Portal and e-sign recipes, then rooms | Zoom, Docusign, PandaDoc |
| Freelancer (design, dev, writing) | 🟢 | Proposals and e-signatures [R], time tracking [R] | Proposal and time-tracking recipes | Harvest, Toggl, Docusign, PandaDoc |
| Accountant, bookkeeper | 🟡 | Client portal with document upload [R], document processing [P], seats [P], accounting software [X] | Portal recipe, document processing, seats | Moneybird, Xero, QuickBooks |
| Lawyer, notary | 🔴 | Confidentiality and EU residency [P], qualified signatures [X], seats [P] | EU residency, multiplayer | Docusign, PandaDoc |
| Recruiter, staffing | 🟡 | CV reading [P: document processing], CRM views [R], LinkedIn messages [X] | Document processing, CRM recipe | HubSpot, Attio |

## 7. Hospitality and food

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Restaurant, café | 🟡 | Menu edits without AI [R: CMS], table reservations [R: booking for covers], pickup orders [R: shop], delivery platforms [X], till [P/X], Google Business [P], Instagram [P] | CMS, reservation and ordering templates, Google Business | none (Square for the till), none official, Square, SumUp |
| B&B, small hotel | 🟡 | Nightly booking with deposits [R], OTA calendars [R: iCal in, as booking does], tourist tax [R] | A stays variant of booking | Calendly, Cal.com |
| Bakery, food truck | 🟢 | Pre-orders work; Instagram [P], Google Business [P] | Approvals | none official |

## 8. Events and education

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Workshops, meetups | 🟢 | Tickets with QR and check-in [R], certificates [R: PDFs] | Ticket template | Luma, Tito |
| Conferences | 🟡 | Ticket volume and check-in app [R], VAT [P], sponsors [R] | Ticket template, Stripe Tax | Luma, Tito |
| Tutor, lessons | 🟢 | Lesson packs [R], video room [P] | Packs on booking; rooms | Zoom |
| Cohort or online school | 🟡 | Customer login [R → P], video hosting [P], live sessions [P] | Course template, video | Mux, Vimeo, Kajabi, Circle |
| School, academy with staff | 🔴 | Seats [P], parent portal [R], minors' data [P] | Multiplayer, a privacy kit | — |

## 9. Marketplaces and communities

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Two-sided marketplace with payouts | 🔴 | Payouts to the founder's sellers: the Stripe proxy refuses accounts, transfers and payouts [P, money, L] | Connect for founders' sellers, under our platform, with KYC and caps | Stripe MCP (own account, reads only) |
| Directory, paid listings | 🟢 | — (subscriptions for listers, database, SEO) | — | — |
| Job board | 🟢 | Paid posts and a newsletter work; list import [P] | — | — |
| Peer-to-peer rental | 🔴 | Payouts, deposits, insurance [P] | Payouts | Stripe MCP (own account, reads only) |
| Member community | 🟡 | Login [R → P], realtime chat [R: apps have Durable Objects] | Community template | Kajabi, Circle |

## 10. Media and publishing

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Newsletter publication | 🟡 | List import, first send ≤ 500 [P], paid tier [R], referrals [R] | Paid-tier recipe, vetted import | Kit, Brevo |
| Niche content or affiliate site | 🟡 | CMS [R], rank tracking [P], display ads [X] | CMS, keyword data | DataForSEO, Semrush |
| Paywalled publication | 🟡 | Login and metered paywall [R → P] | Google login, a paywall template | — |
| Podcast | 🟡 | RSS and audio hosting [R: files + a feed], transcripts work (AI), directories [X] | Podcast template | — |

## 11. Nonprofits and associations

| Type | Fit | Biggest gaps | What would unlock it | Use meanwhile |
|---|---|---|---|---|
| Small charity, donations | 🟡 | Tax receipts per country [R: PDFs], a nonprofit fee rate [P, a decision], Gift Aid and similar [R] | Donation template, a fee decision | Givebutter |
| Association or club (dues) | 🟡 | Member login and directory [R → P], board seats [P], member import [P] | Membership template, seats | HubSpot, Attio |
| Volunteer organisation | 🟡 | Shift sign-up [R], SMS [P] | Shift template | Infobip, Bird |
| Open-source or community funding | 🟢 | — (recurring payments, public page) | — | — |

## Cross-cutting gaps

Ranked by business types unlocked (counted from the tables above) against effort. "Now" is what the founder's AI can do before it's built.

| # | Gap | Kind | Types | Effort | Status | Use meanwhile |
|---|---|---|---|---|---|---|
| 1 | **Customer login** (magic link now, Google login next) and a client portal | R + P | 14 | S | Magic link and portal: batch D (#PRNUM); Google login queued (wave 16) | — |
| 2 | **CMS**: content the client or founder edits without AI | R | 7 | S | Batch D (#PRNUM) | Webflow, WordPress.com |
| 3 | **Proposals and simple e-signatures** | R | 8 | S | Batch D (#PRNUM) | Docusign, PandaDoc |
| 4 | **Agency pack**: handover, agency pricing, white label | P | 7 | M | New (handover is in multiplayer step 1) | — |
| 5 | **Team seats and roles** | P | 10 | M | Planned (multiplayer v1) | ClickUp, Asana |
| 6 | **VAT** (Stripe Tax, OSS) | P | 6 | S | Queued (wave 15) | Moneybird, Xero, QuickBooks |
| 7 | **Paid ads, first-party** | P | 8 | L | Top priority, in progress | Meta Ads, TikTok Ads |
| 8 | **Instagram, Facebook, TikTok, YouTube, Pinterest** | P | 9 | L (approvals only) | Coded, waiting on reviews | Buffer, Metricool |
| 9 | **Google Business Profile** | P | 6 | M after access | Access applied 6 Dec | none official |
| 10 | **SMS and WhatsApp reminders** | P (SMS), X (WhatsApp) | 6 | L (Twilio ISV, Meta) | Not now | Infobip, Bird |
| 11 | **Shop**: catalogue, stock, returns, shipping options | R | 5 | S | Recipe batch B | Shopify, WooCommerce, Shippo, Sendcloud |
| 12 | **Templates for tickets, classes, stays, donations, courses** | R | 9 | S each | New | Luma, Tito, Calendly, Cal.com |
| 13 | **Email sequences** to subscribers, list import | P | 5 | M | New | Kit, Brevo |
| 14 | **Video hosting and video rooms** | P | 6 | M | App platform items (Realtime) | Mux, Vimeo, Zoom |
| 15 | **Rank tracking and Search Console** | P | 3 | M | New | DataForSEO, Semrush |
| 16 | **In-person payments** | P | 4 | M | Not built; QR to a payment link meanwhile | Square, SumUp |
| 17 | **Marketplace payouts** | P | 2 | L, high risk | Not built | Stripe MCP (own account, reads only) |
| 18 | **Image and video generation** | P | 5 | M | Decided: not now | Canva, HeyGen, Runway |
| 19 | **Document processing, EU residency** | P | 4 | M each | App platform items 13, 15 | — |

## Companion tools

Vendor MCP servers a founder adds next to Firmkit in Claude or ChatGPT, for what Firmkit doesn't cover. Each link is the vendor's own page, opened 7 Dec 2026. All are official and remote (a hosted URL, added as a custom connector or from the client's directory, signed in with OAuth) unless the note says otherwise. Most are labelled beta or early access by their vendors: check the vendor page before recommending one.

| Gap | Use meanwhile | Remote URL | Official page | Note |
|---|---|---|---|---|
| E-signature | Docusign | `mcp.docusign.com/mcp` | [docs](https://www.docusign.com/blog/developers/docusign-mcp-server-general-availability) | GA; envelopes from templates or files |
| | PandaDoc | `mcp.pandadoc.com/v1/mcp` | [docs](https://developers.pandadoc.com/docs/use-pandadoc-mcp-server) | Proposals and signing from templates |
| SMS, WhatsApp | Infobip | `mcp.infobip.com/sms`, `/whatsapp` | [docs](https://www.infobip.com/docs/mcp/using-mcp) | A server per channel; the trial sends to verified numbers only |
| | Bird | `mcp.bird.com` | [docs](https://bird.com/docs/ai/mcp-server) | SMS, WhatsApp, email. Twilio's account server is local only |
| Shipping, labels | Shippo | `mcp.shippo.com` | [docs](https://docs.goshippo.com/guides/mcp-server) | Rates, labels, tracking, customs |
| | Sendcloud | `mcp.sendcloud.com/mcp` | [docs](https://sendcloud.dev/docs/getting-started/mcp-server) | EU; labels, returns, service points |
| Physical shop, stock | Shopify | `setup.shopify.com/mcp` | [docs](https://help.shopify.com/en/manual/ai-powered-tools/connecting-ai-tools/shopify-connector-for-claude) | Products, inventory, orders, customers |
| | WooCommerce | one URL per store | [docs](https://woocommerce.com/document/woocommerce-ai/mcp-server) | Needs the WooCommerce AI plugin |
| In-person payments, till | Square | `mcp.squareup.com/mcp` | [docs](https://developer.squareup.com/docs/mcp) | Beta; payments, catalogue, inventory |
| | SumUp | `mcp.sumup.com/mcp` | [docs](https://developer.sumup.com/tools/llms/mcp-server) | Terminal payments through its Cloud API |
| Marketplace payouts | Stripe (own account) | `mcp.stripe.com` | [docs](https://docs.stripe.com/mcp) | Reads Connect accounts and payouts; can't onboard sellers or pay out. Still a gap |
| CRM | HubSpot | `mcp.hubspot.com` | [docs](https://developers.hubspot.com/docs/build-with-ai/remote-mcp-server) | The directory connector needs no setup |
| | Attio | `mcp.attio.com/mcp` | [docs](https://docs.attio.com/mcp/overview) | People, companies, deals, notes |
| Scheduling (staff, classes) | Calendly | `mcp.calendly.com` | [docs](https://help.calendly.com/hc/en-us/articles/36734570264855-Connect-Calendly-to-your-AI-tools-with-Calendly-MCP) | All plans; books, cancels, single-use links |
| | Cal.com | `mcp.cal.com/mcp` | [docs](https://cal.com/docs/mcp-server) | Bookings, event types, availability |
| Accounting | Moneybird (NL) | `moneybird.com/mcp/v1/read_write` | [docs](https://developer.moneybird.com/tools/mcp) | Read or read-write, no deletes |
| | Xero | `mcp.xero.com/mcp` | [docs](https://developer.xero.com/documentation/guides/remote-mcp/overview) | The directory connector is read-only |
| | QuickBooks | `ai-inc.quickbooks.intuit.com/v1/mcp` | [docs](https://quickbooks.intuit.com/learn-support/en-us/help-article/accounting-bookkeeping/use-quickbooks-connector-claude/L3YBlo6Ht_US_en_US) | US only |
| Email sequences, list import | Kit | `app.kit.com/mcp` | [docs](https://developers.kit.com/mcp/kit-mcp) | Paid plans; sequences, tags; broadcasts saved as drafts |
| | Brevo | `mcp.brevo.com/v1/brevo/mcp` | [docs](https://developers.brevo.com/docs/mcp-protocol) | Import, campaigns, SMS; the full server is early access |
| Time tracking | Harvest | `api.harvestapp.com/mcp` | [docs](https://support.getharvest.com/hc/en-us/articles/46293697226381-Harvest-MCP) | Timers, entries, budgets |
| | Toggl | `focus.toggl.com/mcp` | [docs](https://docs.toggl.com/toggl-mcp-and-cl) | All plans |
| Restaurant delivery, reservations | none found | | | No official restaurant-side server (Toast, Uber Eats, Deliveroo, OpenTable) |
| Donations | Givebutter | `mcp.givebutter.com/mcp` | [docs](https://docs.givebutter.com/ai-connections/connect/overview) | Beta, read-only |
| Ads in the founder's own account | Meta Ads | `mcp.facebook.com/ads` | [docs](https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-overview) | Creates campaigns; spends money |
| | TikTok Ads | `business-api.tiktok.com/open_mcp/tt-ads-mcp-flat` | [docs](https://ads.tiktok.com/resources/help/article/about-tiktok-for-business-mcp-server) | Full campaign management. Google Ads: local, no campaign edits; Microsoft: read-only; LinkedIn: none |
| Rank tracking, keywords | DataForSEO | `mcp.dataforseo.com/v3/mcp` | [docs](https://dataforseo.com/model-context-protocol) | Pay as you go; the cheapest |
| | Semrush | `mcp.semrush.com/v2/mcp` | [docs](https://developer.semrush.com/api/basics/semrush-mcp) | Paid API plan. Search Console: community servers, local only |
| Google Business Profile | none official | | | Community servers are local and need Google's API access |
| Images, design | Canva | `mcp.canva.com/mcp` | [docs](https://www.canva.dev/docs/mcp) | Designs, brand kits, PDF, PNG, MP4 |
| Video, voice | HeyGen | `mcp.heygen.com/mcp/v1/` | [docs](https://developers.heygen.com/docs/mcp/overview) | Avatar videos, paid in credits |
| | Runway | `mcp.runwayml.com/mcp` | [docs](https://help.runwayml.com/hc/en-us/articles/51931843164691-Connecting-to-Runway-MCP) | Image and video generation, credits. Voice: ElevenLabs (`api.elevenlabs.io/v1/mcp`) |
| CMS for clients | Webflow | `mcp.webflow.com/mcp` | [docs](https://developers.webflow.com/mcp/reference/overview) | CMS items, pages, roles |
| | WordPress.com | `public-api.wordpress.com/wpcom/v2/mcp/v1` | [docs](https://developer.wordpress.com/docs/mcp) | Free-plan access unclear after 30 Nov 2026 |
| Video hosting | Mux | `mcp.mux.com` | [docs](https://www.mux.com/docs/integrations/mcp-server) | The whole API; use a read-only token |
| | Vimeo | `mcp.vimeo.com/mcp` | [docs](https://help.vimeo.com/hc/en-us/articles/49442010684689) | Beta, Professional plan |
| Video meetings | Zoom | `mcp.zoom.us/mcp/meeting/streamable` | [docs](https://developers.zoom.us/docs/mcp/zoom-meetings-mcp-server/) | Use the directory connector; transcripts |
| Courses, community | Kajabi | `mcp.kajabi.com/mcp` | [docs](https://help.kajabi.com/articles/api-integrations/connect-kajabi-to-claude-or-chatgpt) | Drafts courses, offers, pages |
| | Circle | `app.circle.so/api/mcp` | [docs](https://help.circle.so/p/sso-and-integrations/api/get-to-know-the-circle-mcp) | Business plan |
| Events, tickets | Luma | `mcp.luma.com` | [docs](https://help.luma.com/p/mcp) | Events, tickets, guests |
| | Tito | `go.tito.io/api/mcp` | [docs](https://go.tito.io/whats-new?area=api) | Ticketing, since Nov 2026 |
| Instagram, Facebook, TikTok posting | Buffer | `mcp.buffer.com/mcp` | [docs](https://developers.buffer.com/guides/integrations/mcp.html) | Can publish at once: no approval card |
| | Metricool | `ai.metricool.com/mcp` | [docs](https://help.metricool.com/how-to-connect-metricools-mcp-eqp9h) | Any plan, including Free |
| Client review, team work | ClickUp | `mcp.clickup.com/mcp` | [docs](https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server) | All plans |
| | Asana | `mcp.asana.com/v2/mcp` | [docs](https://developers.asana.com/docs/using-asanas-mcp-server) | Use the directory connector (a pasted URL needs your own OAuth app) |
| Analytics for sites not on Firmkit | PostHog, Plausible | `mcp.posthog.com/mcp`, `plausible.io/mcp` | [PostHog](https://posthog.com/docs/model-context-protocol), [Plausible](https://plausible.io/docs/mcp) | Plausible read-only |

Every companion is a sign-up elsewhere: name it when the founder hits the gap, not before (principle 4), and the gap stays on our list.

## Recommendation

**Target first** (best fit now, fewest platform gaps; every gap below is a recipe):

1. **Coaches, consultants and freelancers.** Booking with payment, quotes and invoices, the inbox, cold outreach, LinkedIn and X posting, downloads. Missing: proposals with e-signature, a client portal, time tracking: all recipes.
2. **Digital products and info creators.** Downloads with licence keys, the newsletter, booking for calls, posting. Missing: VAT (one platform day), course login and video.
3. **Indie SaaS and AI products.** Apps with a database, AI models, crons, Stripe subscriptions, usage meters and the billing portal, email from apps. Missing: Google login (1.5 days) and a SaaS starter template.
4. **Web design and AI agencies, once the agency pack is in.** Each agency brings many companies. Missing: CMS and review links (recipes), then handover, agency pricing and seats (platform).

Not yet: B2C brands that live on Instagram and TikTok (Meta, TikTok reviews), physical e-commerce at volume (shipping, VAT), marketplaces with payouts, clinics and lawyers (data rules).

**Next 5 platform builds** (after ads, which stays first):

1. **Multiplayer v1 with ownership transfer**: seats, roles, attribution, approval rights; handover for agencies. About 2 weeks.
2. **Sign in with Google for apps**, with a tested magic-link login next to it: every portal, course, membership and SaaS. 1.5 days.
3. **Agency plan**: volume pricing and a brand per agency (white label). Jan decides the price; code S to M.
4. **VAT through Stripe Tax** and the OSS report: EU digital sellers, SaaS, shops. 1 day.
5. **Sequences in the newsletter** (welcome series, after purchase) on the newsletter's caps and consent. About a week.

Start the slow approvals now: Twilio ISV (SMS), Google Business Profile (applied), Meta and TikTok reviews (running).

**Recipe batch D** (one PR, half a day each): CMS template, review links on previews, proposals with click-to-sign, monthly client report, customer portal with magic-link login. In review: the client-work skill (#PRNUM). Previews were already open to anyone with their secret link, so review links needed no platform change; what's missing is a way to give a preview a new address.
