# Capabilities compared (/capabilities)

8 December 2026. The draft page /capabilities (`src/platform/pages/compare.ts`): per capability, what OpenPolsia / Firmkit does next to the product most founders would use otherwise. Our side is from the code and the capability pages (`capabilities.ts`), TODO.md and `capabilities-100.md` on the same day. Their side is from their own pages, read on 8 December 2026; the page's code repeats the source list.

## Which product per capability

| Capability | Compared with | Why this one |
|---|---|---|
| Website & apps | Vercel | The usual host for sites built with AI coding tools; previews, rollback, crons and Git like ours. Wix or Squarespace would compare a site builder, not a host for code |
| Email | Google Workspace | The most common business email for small companies |
| Domains | Cloudflare Registrar | We register through it and it sells at cost, so the price row is the fairest check (+10% for us). GoDaddy is bigger, but its site refused every fetch (403), so none of its facts could be checked on its own pages |
| Payments | Stripe directly | We run on Stripe Connect; the alternative is the founder's own Stripe account |
| Phone | Twilio | The best-known phone API, and what our phone runs on: the honest price check, like Cloudflare Registrar for domains. What Twilio needs code or a Studio flow for is marked "Build it yourself"; where it is stronger (countries, scale, everything by API) it gets the ✓. (Quo, formerly OpenPhone, was the first pick: a business-number app at $15–19 a user a month, US and Canada only.) |
| Booking | Calendly | The booking link most people know |
| Video calls | Zoom | The default for video calls with clients |
| Social posts | Buffer | The usual scheduler for small businesses |
| Ads | Google Ads directly | Where most small businesses start; no fee on spend |
| Analytics | Google Analytics 4 | The free default on most websites |
| Files & repos | GitHub | Where most repos live |

Team and handover has no table of its own: "Hand it to a client" (invite as owner) is a row under Website & apps.

## Our side: what is true today, and what is not open yet

- **Ads**: built and tested with paused campaigns on Google, Meta, Microsoft and Snapchat, but `ADS` in wrangler.json opens them for Firmkit's own company only and `ADS_LIVE` is off. The section is tagged "Opening soon" with a "Pending" status row. Change it when ads open to every paid company (TODO: by 31 Dec).
- **Social**: Instagram, Facebook Pages, TikTok (private posts), YouTube, Pinterest and LinkedIn company pages are "Pending" (the networks' review), as on /social.
- **Phone**: open for every company with a saved card (no `PHONE` switch since 9 Dec) and verified on Firmkit up to the purchase; no real call through a bought number yet (TODO 12).
- **Domains**: sales live since 8 Dec at Cloudflare's price + 10%; no real purchase yet (TODO 5).
- **Apps**: up to 500 a company under pricing v3 (`MAX_APPS_V3`). public/pricing.html still says 10 (another agent is changing /pricing).
- **Payments fee**: the page uses `{{FEE_SALES}}`, so it shows the brackets until `FEE_FLAT_FROM` and the flat 10% after.
- **Left out** as not built: VAT on founders' sales (Stripe Tax), IMAP and mail apps, team scheduling, funnels and audiences, pull requests and CI, AI call summaries. They show as "–".

## Their side: sources (read 8 Dec 2026)

**Vercel**
- Hobby $0; Pro $20 a month per developer seat, $20 usage credit included: https://vercel.com/pricing
- Hobby is for personal or non-commercial use only (terms §4): https://vercel.com/legal/terms
- Hobby: 200 projects, 50,000 Web Analytics events a month: https://vercel.com/docs/plans/hobby
- Previews per push and pull request: https://vercel.com/docs/deployments/environments
- Instant rollback and HTTPS certificates included: https://vercel.com/pricing
- Crons: 100 per project; Hobby at most once a day: https://vercel.com/docs/cron-jobs/usage-and-pricing
- Postgres and Redis through Marketplace partners (Neon, Supabase, Upstash): https://vercel.com/docs/storage
- Project transfer by code: https://vercel.com/docs/projects/transferring-projects
- Also seen, not on the page: Vercel sells domains at cost (.com $11.90): https://vercel.com/domains/pricing

**Google Workspace**
- Business Starter $7 per user a month (annual), $8.40 (flexible); Standard $14 / $16.80: https://knowledge.workspace.google.com/admin/billing/understand-google-workspace-bills-and-charges
- Gemini in Gmail on Starter; Meet 100 people on Starter; 14-day trial: https://workspace.google.com/pricing
- 2,000 messages a day per user, mail merge 1,500: https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace

**Cloudflare Registrar**
- At or below what registries and ICANN charge, no markup; free WHOIS redaction; over 430 TLDs: https://www.cloudflare.com/products/registrar/
- Cloudflare nameservers required: https://developers.cloudflare.com/registrar/faq/

**Stripe**
- US: 2.9% + 30¢ per domestic card, no monthly fee; Payment Links and Checkout included: https://stripe.com/pricing
- EEA: 1.5% + €0.25 standard EEA cards: https://stripe.com/nl/pricing
- Stripe Tax: 0.5% per transaction (no-code): https://stripe.com/pricing

**Twilio** (read 8 Dec 2026)
- Voice, US: local number $1.15 a month, toll-free $2.15; inbound local $0.0085 a minute, outbound $0.0140; recording $0.0025 a minute, transcription $0.05 a minute (page: "current as of October 2026"): https://www.twilio.com/en-us/voice/pricing/us
- SMS, US: $0.0083 a segment in and out (long code and toll-free), plus carrier fees per message ($0.0035–0.005 outbound); A2P 10DLC "subject to registration onboarding fees" (page: "current as of November 2026"): https://www.twilio.com/en-us/sms/pricing/us
- A2P 10DLC fees: brand $4.50 (sole proprietor) or $46 (standard, with secondary vetting) once; campaign vetting $15 once; campaign $1.50–10 a month by use case: https://help.twilio.com/articles/1260803965530-What-pricing-and-fees-are-associated-with-the-A2P-10DLC-service-
- Numbers in "100+ countries"; numbers need regulatory verification in the Trust Hub: https://www.twilio.com/en-us/phone-numbers
- Our side at + 10%: a US local number $1.27 a month; a forwarded call is two legs (in $0.0085 + out $0.014 = $0.0225 a minute at Twilio), about 2.5¢ a minute with ours.

**Calendly**
- Free: 1 event type, 1 calendar; Standard $10 a seat a month (annual), $12 monthly; Teams $16 / $20; payments (Stripe, PayPal) and reminders from Standard; 6 calendars on Standard: https://calendly.com/pricing
- Google, Outlook, Exchange: https://calendly.com/scheduling/calendar-connections
- Cancel and reschedule links on every plan: https://calendly.com/help/how-to-include-cancel-and-reschedule-links-for-invitees
- Zoom, Meet, Teams on every plan; no video of its own: https://calendly.com/help/how-to-schedule-with-video-conferencing

**Zoom**
- Basic: 40 minutes, 100 people; Pro $14.16 a user a month (annual), $16.99 monthly, 100 people, 30 hours, 10 GB cloud; waiting room on every plan; unlimited AI summaries on paid plans: https://zoom.us/pricing
- Vanity URL (yourcompany.zoom.us) on Business and up: https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0061540

**Buffer**
- Free: 3 channels, 10 scheduled posts each; Essentials $5 a channel a month, Team $10 (yearly billing); approvals on Team; AI assistant on every plan; networks: Bluesky, Facebook, Google Business Profile, Instagram, LinkedIn, Mastodon, Pinterest, Threads, TikTok, YouTube Shorts, X (no Telegram or Discord): https://buffer.com/pricing

**Google Ads**
- No flat fees or monthly subscriptions: https://business.google.com/us/resources/articles/how-much-google-ads-cost/
- No minimum spend: https://business.google.com/us/google-ads/how-ads-work/
- Performance Max: YouTube, Display, Search, Discover, Gmail, Maps: https://support.google.com/google-ads/answer/10724817
- Advertiser verification: https://support.google.com/adspolicy/answer/9703665

**Google Analytics 4**
- Free; 360 on request: https://marketingplatform.google.com/about/analytics/
- Cookies `_ga`, 2 years: https://support.google.com/analytics/answer/11397207
- Retention 2 or 14 months: https://support.google.com/analytics/answer/7667196
- Explorations (funnels and more), audiences, BigQuery export on the free version: https://support.google.com/analytics/answer/7579450, https://support.google.com/analytics/answer/11202874

**GitHub**
- Free: unlimited private repos, 2,000 Actions minutes a month; Team $4 a user a month: https://github.com/pricing

## Not checked on an official page (check before publishing)

- Google Workspace SMTP relay for app email ("Partial") and that Workspace needs a domain of your own.
- GA4: EU consent before cookies (from search summaries of support.google.com), known bots left out.
- Calendly: embedding, buffers and minimum notice; Teams round robin ("On Teams").
- Zoom's desktop and phone apps; Buffer's queue per channel; Vercel's frameworks line.
- Stripe restricted keys ("Partial" for live changes).
- Twilio: the A2P 10DLC fees are from a help-center search summary; "Call log: in its console" and "Build it yourself" rows are from what Twilio is (an API), not a page that says so.
- GoDaddy: nothing could be read (403); not used.
