# Ads: competitors

Research of 8 December 2026. Who else lets a small business run paid ads on several networks, and how Firmkit's ads compare. Firmkit's own model: [ads.md](ads.md), [ads-legal.md](ads-legal.md), [ads-build.md](ads-build.md), skill `run-ads`. Fees and networks come from the vendors' own pages where we could read them; **unverified** marks the rest. "Time to first ad" is our estimate unless a source is given: almost no vendor publishes it.

## Short answer

- **Two models.** Most tools (kind A) manage the business's **own** ad accounts: the business signs up and verifies at each network first. Few services (kind B) run the ads on **their own** accounts, so the business never signs up at a network.
- **The reseller model has precedents**: Polsia (Meta, 20% of budget), Wix (Google and Meta, 15%), Shopify Shop Campaigns (Shop's own Meta accounts, pay per customer), AdRoll (display, media marked up), Yelp (its own site). Agencies like Thryv, LocaliQ, Hibu and Vendasta resell too, with contracts and undisclosed fees.
- **Firmkit is the cheapest reseller we found**: network spend + 10%, no monthly fee, no contract. Polsia takes 25% on top of what Meta gets, Wix 17.6%.
- **Firmkit is the only one in the AI itself** that runs ads on its own accounts. Every AI and MCP ad tool we found (the networks' official MCP servers included) needs the business's own ad accounts.
- **Competitors are ahead** on creatives (images, video, AI variations), on optimization (daily automatic bid and budget changes), on network count (Smartly 10+, AdRoll display) and on budget size (our Tier 1 is €20 a day).

## The two kinds

| | Kind A: the business's own ad accounts | Kind B: the vendor's ad accounts |
|---|---|---|
| Business signs up at the network | yes, at each one | no (or only a Page) |
| Network verification | the business does it, per network | the vendor's, plus its own check |
| Who pays the network | the business | the vendor |
| Typical fee | flat monthly subscription, often tiered by spend; no % of spend | % of spend or of budget; sometimes a monthly plan or contract |

## Firmkit, for comparison

| | |
|---|---|
| Kind | B |
| Networks | Google, Microsoft, Meta (Facebook, Instagram), Snapchat; TikTok pending ([ads-build.md](ads-build.md)) |
| Ad account | Wilmake B.V.'s own, one per company |
| Fee | network spend + 10% + VAT where it applies; no monthly fee for ads; unused money goes back |
| Verification | one ID check (Stripe Identity: document + selfie), sanctions screening |
| Steps to first ad | ID check, one top-up, one confirm click per campaign; the AI writes the ad |
| Limits | Tier 1: €20 a day per company, €200 open per founder; rising with history ([ads-legal.md](ads-legal.md#fraud-rules)) |
| Customer | anyone running a business from Claude, company or not (consumers with extra steps) |

## Kind B: resellers and managed services

| Vendor | Networks | Ad account | Fee | Verification | Steps to first ad | Customer | AI |
|---|---|---|---|---|---|---|---|
| **Polsia** ([terms §3F](https://polsia.com/terms)) | Meta (Facebook, Instagram). Google Ads setup is in its app code ("Link billing in Google", "Waiting for Google approval"); live status **unverified** | Polsia's own (shared, per our [comparison](polsia-comparison.md)) | **20% of the budget** ("80% goes to Meta", so 25% on top of media). Daily budget 10 to 1,000 credits, taken from Polsia credits; Meta Ads only on paid plans | none found in its terms (**unverified**) | set a daily budget, click "Run Ads"; the first charge waits until Meta accepts the ad | AI-run businesses | Polsia's agent makes and manages the campaign |
| **Wix: Google Ads with Wix** ([overview](https://support.wix.com/en/article/about-google-ads-with-wix), [pay-as-you-go](https://support.wix.com/en/article/google-ads-with-wix-how-pay-as-you-go-works)) | Google | A new account made for the business, managed only in Wix ("You cannot access any Google Ads with Wix data from Google's interface") | spend + **15%** + VAT, billed monthly; or a monthly plan. Average daily spend at most $84 | $0 card check; needs a Premium plan, a published site and its own domain | about 4 steps in the Wix dashboard | Wix site owners | Performance Max; Google suggests texts |
| **Wix: Facebook & Instagram Ads** ([budget FAQ](https://support.wix.com/en/article/facebook-instagram-ads-faqs-about-the-campaign-budget-and-subscription), [permissions](https://support.wix.com/en/article/giving-wix-permissions-for-facebook-ads)) | Meta | "Wix creates a new Meta Ads account for you"; the business must be admin of its Facebook Page and Business Manager | monthly plan, **85% to Meta, 15% Wix** (17.6% on top of media); from $150 a month | as above, plus a Facebook Page and Business Manager | dashboard steps + Facebook permissions | Wix site owners | "AI Targeting" |
| **Shopify Shop Campaigns** ([help](https://help.shopify.com/en/manual/online-sales-channels/shop/shop-campaigns/manage)) | Shop app; Meta from Shop's own accounts | Shop's own Facebook and Instagram accounts (from a search snippet of that page; **unverified** in full) | pay per new customer, with a maximum cost per customer and a daily budget | Shopify Payments required | starts within minutes, new stores pending up to 24 h | Shopify shops | Shopify Audiences |
| **AdRoll** ([pricing](https://www.adroll.com/pricing), [help](https://help.adroll.com/hc/en-us/articles/5638393691021)) | own display, video, CTV, native; Meta, TikTok, Pinterest on the business's accounts | mixed: display bought and billed by AdRoll; social on the business's own | "dynamic pricing based on CPM", no minimum; markup not published (**unverified**) | none at AdRoll; the networks' own for social | **unverified** | online shops, B2B | AI audiences, "AI Assistant" |
| **Yelp Ads** ([MediaPost](https://www.mediapost.com/publications/article/401801/yelp-uses-ai-for-smarter-ad-optimization-performa.html), [WebFX](https://www.webfx.com/blog/ppc/yelp-advertising-costs/)) | Yelp only | Yelp's own site | pay per click; about $5 a day minimum (**unverified** on Yelp's site) | a Yelp business page | self-serve | local businesses | picks photos and reviews |
| **Thryv Leads Lift** ([terms](https://www.thryv.com/leads-lift-terms-conditions/)) | Google, Bing | the business pays Google and Bing directly, so probably the business's own (**unverified**) | management fee as a % of spend, rate per order (not public); paid in advance; **6-month minimum** | sales process | **unverified** | local services | none found |
| **LocaliQ** (Gannett; includes ReachLocal, WordStream) ([AU media terms](https://localiq.com/au/legal/terms-and-conditions/media-products/), [AU promo](https://localiq.com/au/legal/search-ads-promotion-terms-and-conditions/)) | Google, Bing, Meta | **unverified**; Meta needs admin access to the client's own account | media + management in one fee per cycle; Australian promo $1,200 to $5,000 a cycle, at least 5 cycles; setup fees | sales process | **unverified** | local businesses | none found |
| **Hibu One** ([pricing](https://www.hibu.com/digital-marketing/pricing), [Capterra](https://www.capterra.com/p/207701/Hibu/)) | search, display, social | **unverified** | custom quote, 6 to 12-month contracts, setup fee; Capterra lists $449 a month (**unverified**) | sales process | **unverified** | local businesses | "AI + human" |
| **Vendasta Ads** ([page](https://www.vendasta.com/advertising/digital-advertising-services/)) | Google, Bing or Meta (one per plan); YouTube, LinkedIn | **unverified** | spend + management fee (rate not public); the reselling agency sets its own price | through an agency | Vendasta's team launches | agencies, white-label | AI planner |
| **GoDaddy Digital Ads / Airo** ([press, Oct 2025](https://www.manilatimes.net/2025/10/09/tmt-newswire/pr-newswire/godaddy-brings-ai-powered-digital-ads-to-entrepreneurs-empowering-faster-online-growth/2197554)) | Google, Meta, Yelp | the business's own for Google and Meta; Yelp paid through GoDaddy | GoDaddy's fee **unverified**; higher plans only | the networks' own | Airo writes a campaign "in minutes", live after approval | GoDaddy customers | Airo writes the copy and keywords |

Also checked: **Hostinger** (Google only, the business's own account, no Hostinger fee, [blog](https://www.hostinger.com/blog/google-ads)); **Shopify Campaign Autopilot** (Meta, Microsoft, Snapchat; free on paid plans, ad spend only; early access, account ownership not stated, [blog](https://www.shopify.com/blog/introducing-campaign-autopilot)); **Square** (Google and Meta on the merchant's own accounts, [help](https://squareup.com/help/us/en/article/7995-set-up-google-ads-on-square)); **Mailchimp** (Facebook, Instagram, Google remarketing, "no additional markup", [features](https://mailchimp.com/features/instagram-ads/); Intuit is selling Mailchimp, [Fortune](https://fortune.com/2026/11/20/intuit-sell-mailchimp-3-68-billion-ai-reshapes-growth-strategy-cfo/)); **Scorpion** (Google, Local Services Ads; base fee + spend, [FAQ](https://www.scorpion.co/faqs/)); **Yext** (bought Flamel.ai for local paid ads, [ppc.land](https://ppc.land/yext-acquires-flamel-ai-to-localise-paid-ads-for-franchise-brands/); details **unverified**). **Squarespace** and **Weebly**: no ads product found.

**Changed:** Google stops new Smart campaigns from 23 Sep 2026 ([Google](https://developers.google.com/google-ads/api/docs/smart-campaigns/overview)). Resellers that built on them (Wix among others) move to Performance Max.

### Effective fee on media

What the vendor takes per $100 that reaches the network:

| Vendor | Fee as stated | On top of $100 of media |
|---|---|---|
| Firmkit | 10% on top of spend | $10 |
| Wix (Google, Meta) | 15% (Google: on top of spend; Meta: 15% of the plan) | $15 (Google), $17.65 (Meta) |
| Polsia (Meta) | 20% of the budget | $25 |
| Shopify Shop Campaigns | per customer, not per spend | n/a |
| Thryv, LocaliQ, Hibu, Vendasta, AdRoll | not published | **unverified** |

## Kind A: tools on the business's own ad accounts

None of these runs its own identity check. The business must first have, verify and pay each network account itself (Google advertiser verification, Meta business verification, and so on).

| Tool | Networks | Price | Trial | Customer | AI / MCP |
|---|---|---|---|---|---|
| **AdEspresso** (Hootsuite) ([pricing](https://adespresso.com/pricing/)) | Facebook, Instagram (Google seems dropped, **unverified**) | $49/mo (to $1k spend), $99, from $259 | 14 days | small businesses, agencies | none found |
| **Madgicx** ([pricing](https://madgicx.com/pricing), [MCP](https://madgicx.com/facebook-ads-mcp)) | Meta; reports for Google, TikTok | $45 to $329/mo by monthly spend | 7 days | online shops | MCP: reads, pauses, budgets; "does not create campaigns or ads" |
| **Bïrch** (was Revealbot) ([pricing](https://bir.ch/pricing), [MCP](https://help.bir.ch/en/articles/15957026-birch-mcp-overview-use-cases)) | Meta, Google, Snapchat, TikTok | $49 / $99/mo, enterprise custom | 14 days | performance buyers | MCP for rules and logs |
| **Smartly.io** ([platforms](https://www.smartly.io/platforms)) | Meta, Google, YouTube, TikTok, Snapchat, Pinterest, LinkedIn, Reddit, Amazon, Spotify, CTV | demo only, **unverified** | none | large brands, agencies | "Synapse" agents |
| **Ryze AI** ([pricing](https://www.get-ryze.ai/pricing)) | Google, Meta, Microsoft, TikTok, LinkedIn | $89/mo flat; agency $279 | 7 days | small businesses, Shopify, agencies | MCP on every plan; changes approved one by one |
| **Albert.ai** (Zoomd) ([home](https://albert.ai/)) | Meta, YouTube, TikTok, Bing, DV360 | **unverified** | none | mid-size to large | self-optimizing campaigns |
| **Optmyzr** ([pricing](https://www.optmyzr.com/pricing/)) | Google, Microsoft, Amazon, Meta, LinkedIn | by spend; about $209 to $299/mo entry (**unverified**, [Capterra](https://www.capterra.com/p/156308/Optmyzr/pricing/)) | yes | search specialists, agencies | MCP; rules from plain language |
| **Adzooma** ([pricing](https://www.adzooma.com/pricing)) | Google, Microsoft, Meta | free; $69 / $179/mo | free plan | small businesses | none found |

Time to a first ad with these tools: under an hour once the network accounts exist (**unverified**). The network sign-up and verification come first: for Google up to 5 business days, sometimes 30 ([ads.md](ads.md#google-not-to-thousands-soon)).

### The networks' own AI and MCP servers

| Network | MCP / AI | Creates campaigns? | Needs | Source |
|---|---|---|---|---|
| Google | Google Ads MCP (open source) | **no**: reads; writes only assets and labels | own account, Cloud project with API access | [GitHub](https://github.com/googleads/google-ads-mcp) |
| Google | Ads Advisor (Gemini in Google Ads), Performance Max | suggests and applies fixes; PMax automates bids and placements | own account | [Google blog](https://blog.google/products/ads-commerce/ads-advisor-and-analytics-advisor/) |
| Meta | Ads MCP server (`mcp.facebook.com/ads`), July 2026 | **yes**: "Create and edit ads, ad sets, and campaigns" | own account, Facebook Login for Business; partners need Advanced Access | [overview](https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-overview), [blog](https://developers.facebook.com/blog/post/2026/07/16/meta-ads-mcp-server/) |
| Meta | Advantage+ | automated targeting, budgets and creative variations | own account | [eMarketer](https://www.emarketer.com/content/meta-expands-ai-business-assistant-all-advertisers-its-latest-push-toward-automation) |
| Microsoft | Advertising MCP | **no**: explore, report, audit | own account | [Microsoft](https://about.ads.microsoft.com/en/solutions/technology/mcp-server) |
| TikTok | TikTok for Business MCP, June 2026 | **yes**: campaigns, budgets, targeting, creative | own account | [help](https://ads.tiktok.com/resources/help/article/about-tiktok-for-business-mcp-server?lang=en) |
| Snapchat | Ads MCP | **no**: read-only, writes planned | own business login, admin approval | [Snap docs](https://developers.snap.com/marketing-api/Ads-MCP/Introduction) |
| Amazon | Ads MCP, open beta Feb 2026 | **yes** | Amazon Ads partners with API credentials only | [Amazon](https://advertising.amazon.com/en-us/library/news/amazon-ads-mcp-server-open-beta/) |

Meta's reported plan to fully automate ad creation by end of 2026 ([Marketing Dive](https://www.marketingdive.com/news/meta-plans-to-enable-fully-ai-automated-ads-by-2026/749613/)): no official launch found (**unverified**).

### Third-party AI and MCP ad tools

All work on the business's own ad accounts. None takes a % of spend.

| Tool | Networks | Creates campaigns? | Price |
|---|---|---|---|
| **Pipeboard** ([pricing](https://pipeboard.co/pricing), [GitHub](https://github.com/pipeboard-co/meta-ads-mcp)) | Meta (open source); hosted: 11 platforms, changes on 7 | yes, starting paused | free (2 accounts); $29.90 to $199/mo |
| **Adspirer** ([pricing](https://www.adspirer.com/pricing)) | Google, Meta, LinkedIn, TikTok, Amazon | yes, paid plans | free; $40 to $167/mo |
| **GoMarble** ([pricing](https://www.gomarble.ai/pricing)) | not named on the pricing page | yes, from the Operator plan, each change approved | $139 to $799/mo by spend |
| **Flyweel** ([pricing](https://flyweel.co/pricing)) | Meta, Google, TikTok | MCP read-only (**unverified**); sells ad-spend cards in the US | $0 to $299/mo |
| **Composio** ([toolkit](https://composio.dev/toolkits/metaads)) | Meta and others | yes; you register your own Meta app | free tier |
| **Zapier MCP** ([Google Ads](https://zapier.com/mcp/google-ads)) | Google, Facebook Lead Ads | Google: campaign status only | Zapier plans |

**Google's proxy rule (31 Aug 2026):** Google bans hosted "programmatic proxies", MCP servers included, that pass requests from many independent businesses through to the Google Ads API. An advertiser's own automation and open-source tools run with the user's own credentials are exempt ([policy](https://support.google.com/adspolicy/answer/6169371), [Google blog](https://developers.google.com/ads/blog/posts/2026/08/making-google-ads-more-secure-with)). Hosted multi-customer Google connectors (Pipeboard, Adspirer, Ryze) look exposed; that is our reading, not confirmed by any vendor. Firmkit's design (our own agency tool on our own accounts, the founder approves each campaign) still needs Google's review ([ads.md](ads.md#5-google-ads-youtube)).

## What this means for Firmkit

### The reseller model is validated

- Wix sells ads on accounts it creates and controls, at 15%. Polsia, the product we copy, sells Meta ads from its own account at 20% of the budget. Shopify runs ads from Shop's own Meta accounts. AdRoll and Yelp sell media they buy themselves.
- No precedent puts this inside the AI: every AI and MCP ad tool needs the business's own ad accounts, and the official MCP servers need a verified account at each network.

### Where Firmkit is different

- **In the AI**: the founder's Claude writes, proposes and reports. No dashboard, no ad tool, no network login.
- **4 to 5 networks on one balance**: Google, Microsoft, Meta, Snapchat, TikTok pending. Polsia has Meta (Google in progress), Wix Google and Meta.
- **The lowest reseller fee**: 10% on top, against $15 to $25 per $100 of media at Wix and Polsia. No monthly fee, no contract (Thryv: 6 months; Hibu: 6 to 12; LocaliQ: 5 cycles).
- **Any business**: no website builder plan, no Shopify Payments, no Facebook Page, no company required.
- **Unused money comes back**; Polsia doesn't charge for unspent budget either, Wix gives no refunds on Meta plans.

### Where competitors are ahead

- **Creatives**: Wix "AI Targeting", Meta Advantage+ and creative tools make images, video and variations. Firmkit uses what the founder's AI writes and an uploaded image.
- **Optimization**: Madgicx, Bïrch, Ryze and Optmyzr change bids and budgets daily. Firmkit reviews weekly; changes are new campaigns.
- **Networks and formats**: Smartly covers 10+; AdRoll has display and retargeting. No pixels or retargeting in Firmkit v1 ([ads-legal.md](ads-legal.md#gdpr)).
- **Budget size**: Tier 1 is €20 a day per company. Wix allows $84 a day on Google, Polsia up to 1,000 credits a day.
- **Live today**: Wix and Polsia are live at scale; Firmkit waits on the networks' approvals and `ADS_LIVE`.

### Suggestions

1. **Say the fee plainly, with the comparison.** "Network cost + 10%. No monthly fee." On /alternatives/polsia, add the effective fee line: $10 vs $25 per $100 of media. Link Polsia's and Wix's own pages as sources.
2. **Use the networks' own automation.** Launch Google as Performance Max (Smart campaigns are gone) and Meta as Advantage+ through the API, where the founder's goal fits. That closes most of the optimization gap at no build cost.
3. **A daily check, not only a weekly report.** A routine (`setup-routines`) that reads `ads` daily and proposes one change as a card: pause a weak ad, move budget. Each change stays behind the founder's click, like Ryze and GoMarble.
4. **Better creatives in the skill.** Add image and short-video patterns to `run-ads` creatives.md, and ask for 2 to 3 variations per campaign so the network can test them. Prompt rules, no new platform feature.
5. **Lead with "no sign-up anywhere".** The official MCP servers make kind A easy for people who already have verified ad accounts. Our edge is the founder without them: one ID check, one top-up, one click. A founder with their own Meta or TikTok account can still use those networks' MCP servers: a recipe in the skill, lower priority.
