# Paid ads, first-party

Research of 7 December 2026, a synthesis of four research reports (legal and money; the networks' reseller and API terms; reach for small businesses; the build). Not legal or tax advice: the points marked **ask the accountant** or **ask a lawyer** go to them before launch. Claims we could not check against a primary source are marked **unverified**. Earlier work on prepaid credits: [company-credits.md](company-credits.md).

**Legal, tax and network rules are decided in [ads-legal.md](ads-legal.md)** (7 Dec 2026, after a tax adviser's, a lawyer's and the networks' review). Where this file differs, ads-legal.md wins.

## The goal

The founder's AI creates and runs paid ads, **first-party**: the founder never makes an account at an ad network.

- Firmkit runs the ads on **its own ad accounts**, as a reseller: we sell an "ad management service".
- Paid in advance from the founder's Firmkit wallet.
- The founder approves each campaign (a card): budget, dates, creatives, targeting.
- Caps per campaign, company and platform, and a kill switch.

Jan's thesis: this is a major driver of Polsia's growth. Ads bring traffic fast, traffic brings the first sign-ups and sales, and that keeps founders (retention). We earn a fee on the spend.

## Short answer

1. **Legal and money first**: run it in a BV, with every ad account in the BV's name from day one. Sell it as our own service (principal), so the wallet is not e-money or a payment service.
2. **Channels**: only networks that scale programmatically to thousands of founders (see "Scale to thousands"): TikTok and Snapchat first, then Meta 2-tier, Microsoft, Google. Reddit, LinkedIn, X and Pinterest are dropped.
3. **Build**: a network-agnostic core first (advertiser profile, wallet rules, campaign card, caps, reports), then one adapter per network in the order the approvals come in.
4. **Fee**: proposal 10% of ad spend, the same as the sales fee. Jan decides.

## Scale to thousands (7 Dec 2026)

**Rule (Jan):** ads must scale fully programmatically to thousands of businesses on our accounts. A per-founder step the **founder** can do (upload documents to us, click a link) is fine. A step only **we** can do by hand in the network's UI is not.

**Dropped:** Reddit and LinkedIn (ad accounts or Company Pages created by hand), X and Pinterest (billing added by hand). The channel notes below stay for reference.

### TikTok: yes, after TikTok raises our ad-account limit

- The Business Center's ad-account limit is unpublished ("varies by BC type"); ask the account manager ([create ad accounts in Business Center](https://ads.tiktok.com/help/article/create-ad-accounts-in-business-center?lang=en)).
- Ad account by API, `/bc/advertiser/create/`: company name, industry, country, billing address, VAT id.
- Documents by API too: `/bc/image/upload/` returns the `license_image_id` and `qualification_image_ids`. Required only in FR, BR, MX, CN and HK.
- An agency Business Center needs the founder's site link. Accounts with an already-verified legal-entity certificate are approved automatically (see the models in the [SDK](https://github.com/tiktok/tiktok-business-api-sdk)).
- Billing: one prepaid Business Center balance, `/bc/transfer/` to each ad account, budgets by API. Billing groups are allowlist-only.
- A founder without a company: probably not allowed (**unverified**).
- Nothing we do by hand.

### Snapchat: yes, after Snap allowlists the Public Profile API

- Since Feb 2024 every ad creative needs a Public Profile id ([creatives](https://developers.snap.com/api/marketing-api/Ads-API/creatives)).
- The Public Profile API is allowlist-only, through a Snap contact ([get started](https://developers.snap.com/api/marketing-api/Public-Profile-API/GetStarted)).
- Fallback: one Firmkit profile with a per-founder `brand_name` (**unverified** whether Snap allows it).
- Ad accounts by API (`agency_representing_client=true`), up to 15 per request ([API patterns](https://developers.snap.com/api/marketing-api/Ads-API/api-patterns)), our funding source attached at creation. No published cap.
- The founder gives a business name and country.
- Spend caps on campaign budgets (account spend caps only for insertion-order accounts). A line of credit through Snap's partner team ([funding sources](https://developers.snap.com/api/marketing-api/Ads-API/funding-sources)).

### Meta 2-tier: yes, after Meta grants 2-tier access, a credit line and Page creation

- "Access to these APIs is limited. Contact your Meta representative" ([2-tier BM solution](https://developers.facebook.com/docs/business-management-apis/2tier-bm-solution/)). Plus App Review for `business_management` and `ads_management`.
- Built for "hundreds or thousands" of child businesses. At most 5 child businesses per founder's Facebook user ([set up child businesses](https://developers.facebook.com/docs/business-management-apis/2tier-bm-solution/guides/setup-cbm)).
- The child business is created with the **founder's own Facebook login**, and the founder must be an admin of a Facebook Page. A founder step: fine.
- Creating Pages by API is allowlist-only.
- Billing: the parent's credit line shared through `owning_credit_allocation_configs`; the amount per child is the spend cap. Without a credit line, a card is entered by hand per child: doesn't scale.
- Needs Business Verification of the BV first.

### Microsoft Aggregator: account creation scales; identity verification likely by hand on our side (unverified)

- `SignupCustomer` with the aggregator role creates the customer and account; spend rolls up to our invoice ([SignupCustomer](https://learn.microsoft.com/en-us/advertising/customer-management-service/signupcustomer?view=bingads-13), [sample](https://learn.microsoft.com/en-us/advertising/guides/code-example-customer-signup?view=bingads-13)).
- Advertiser identity verification (registration extract or ID, matching address, 3–5 business days) has no documented API or agency flow.
- The aggregator role is at Microsoft's discretion (the Partner Program reportedly wants 6 months of spend, **unverified**).
- Ask Microsoft whether the client can complete verification by a link, or inherit ours.

### Google: not to thousands soon

- Creating client accounts needs a manager account (MCC) with more than $1,000 in spend ([create an account](https://developers.google.com/google-ads/api/docs/account-management/create-account)).
- Active client accounts by highest monthly spend: under $10k → 50; $10k–$500k → 2,500; over $500k → no cap; 85,000 in total ([account limits](https://support.google.com/google-ads/answer/7526520)).
- Basic access: 15k operations a day; Standard after an audit. Developer tokens sunset 9 Sep 2026 ([access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels)).
- Verification: the API only starts it and returns an action URL ([advertiser identity verification](https://developers.google.com/google-ads/api/docs/account-management/advertiser-identity-verification)). With agency billing the founder must be an admin of a Google payments profile and complete the link ([agency billing](https://support.google.com/google-ads/answer/9945851)), so the founder needs a Google account.
- Organizations: a registration document plus a code by phone or business email. Individuals: a government ID plus a video selfie. Up to 5 business days, sometimes 30.
- Start the MCC early so spend history builds.

### What the founder provides

| Network | Founder provides | Company required? | How it's submitted | By hand on our side |
|---|---|---|---|---|
| TikTok | company name and industry, VAT id, address; licence only in FR, BR, MX, CN, HK | probably yes | API, from their uploads to us | nothing |
| Snapchat | business name and country | no (**unverified**) | API | nothing, if the Public Profile API is allowlisted |
| Meta 2-tier | their Facebook login and a Page | no | the founder's own login | a card per child, only without a credit line |
| Microsoft | registration extract or ID, matching address | no | no API | identity verification, probably (**unverified**) |
| Google | registration document and a phone or email code, or ID and a video selfie | no | a link for the founder (needs a Google account) | nothing |

### New order

After the BV:

1. **TikTok**: API for Business access; ask the account manager for the ad-account limit and the prepaid balance.
2. **Snapchat**: ask Snap for the Public Profile allowlist (or whether a shared profile is fine) and the account cap.
3. **Meta**: Business Verification of the BV, then ask the Meta rep for 2-tier access, a credit line and Page creation (needs a clean admin profile).
4. **Microsoft**: ask for the aggregator role, and whether client identity verification can be done by the client or inherited.
5. **Google**: create the MCC now so spend history builds; the rest later.

Pilots for Claude: TikTok first if its access comes fastest, Snapchat second. The Reddit pilot is dropped.

## Legal and money (must before launch)

### Entity: a BV

- Ads run in **the BV** (decided). W, the platform's contracting party today, is a sole proprietorship. The BV sells ads with its own terms section, Stripe account and ad balance per company; the whole platform moves to the BV later ([ads-legal.md](ads-legal.md#structure)).
- Open **every ad account in the BV's name from day one**. Moving verified ad accounts and business portfolios to another legal entity later is painful (re-verification, history and billing lost; **unverified** per network).
- Why: as a sole proprietorship (eenmanszaak) the owner is personally liable for network debts, chargebacks and claims.
- A new BV costs about €400 to €2,000 at a notary and takes 3 to 7 days (**unverified**, from [KvK](https://www.kvk.nl/) and [Holdwise](https://www.holdwise.nl/) pages).

### We are the seller, not a payment service

- We buy media **in our own name** and sell our own "ad management service". The founder's wallet credit is spendable only with Firmkit.
- That keeps it outside e-money: e-money must be accepted by someone other than the issuer ([EMD2](https://eur-lex.europa.eu/eli/dir/2009/110/oj) Art. 2(2)).
- Avoid an agent or remittance model, where we pay the network on the founder's behalf: that is a payment service under [PSD2](https://eur-lex.europa.eu/eli/dir/2015/2366/oj).
- ~~Refundable on request~~: **not** on request (that looks like a deposit, Wft art. 3:5). Refunds only within 14 days of a top-up, when the contract ends, or when we refuse or stop the service, to the original payment method; a balance cap; no interest ([ads-legal.md](ads-legal.md#payments-law)).
- Precedent: Wix sells ads this way, with a 15% fee (Wix's refund policy page; **unverified** in detail).

### Liability and content

- We likely **co-publish** the ads we run (UCPD [2005/29](https://eur-lex.europa.eu/eli/dir/2005/29/oj) Art. 2(b); Dutch Civil Code BW 6:194 on misleading advertising). Compare the CJEU on ad services, [C-236/08](https://curia.europa.eu/juris/liste.jsf?num=C-236/08) (Google France).
- Terms:
  - the founder is the advertiser;
  - the founder warrants the content and the rights to it;
  - indemnity, and a cap on our liability;
  - our right to refuse, pause or stop any ad.
- **Banned categories** (refused before the card is shown): gambling, medicines, crypto and financial products, tobacco, and **political or issue ads worldwide**.
  - The EU political advertising regulation (TTPA, [2024/900](https://eur-lex.europa.eu/eli/reg/2024/900/oj)) applies since 10 Oct 2025.
  - Meta and Google stopped political ads in the EU.

### DSA transparency

- [DSA](https://eur-lex.europa.eu/eli/reg/2022/2065/oj) Art. 26: each ad shows **on whose behalf** it runs (the founder's business) and **who paid**: the BV (decided, [ads-legal.md](ads-legal.md#dsa-and-ttpa)).
- The privacy notice must say these names are published.
- No targeting on sensitive data and no profiling of minors.

### VAT

- One supply: an advertising service. Reselling in our own name counts as supplying it ourselves ([VAT Directive 2006/112](https://eur-lex.europa.eu/eli/dir/2006/112/oj) Art. 28).
- EU businesses: reverse charge (check the VAT number in VIES, report on the ICP return).
- EU consumers: **Dutch VAT** until the BV's cross-border consumer sales pass €10,000 a year; OSS only from then (not at launch).
- Outside the EU: out of scope of Dutch VAT. UK and Swiss consumers: no ads (business customers only there).
- Top-ups of the BV's ad balance: **no VAT at top-up**; VAT on a monthly invoice for what ran. Details and the quarterly checklist: [ads-legal.md](ads-legal.md#vat-and-filings).

### Fraud

- Spend only **cleared funds**.
- Cards with 3DS and Stripe Radar; prefer iDEAL and SEPA credit transfer.
- New wallets: lower caps and a holding period before the first spend.
- ID and sanctions check before the first campaign.
- One ad account per founder company, so one bad advertiser doesn't take the others down.
- The numbers (card exposure caps, limits by tier, automatic stops): [ads-legal.md](ads-legal.md#fraud-rules).

### Founders without a company

- Treat them as consumers.
- On **every** campaign approval (not only the first): an unticked box asking to start within the withdrawal period. The right ends only when the campaign has fully run; a withdrawal before that costs what ran ([CRD 2011/83](https://eur-lex.europa.eu/eli/dir/2011/83/oj) Art. 14(3) and 16(a)). Who counts as a consumer: [C-269/95](https://curia.europa.eu/juris/liste.jsf?num=C-269/95) (Benincasa). Card and email texts: [ads-terms-draft.md](ads-terms-draft.md).

### Fee transparency

- **Google**, [third-party policy](https://support.google.com/adspolicy/answer/6086450):
  - disclose the fee before the first purchase and on invoices;
  - monthly reports with Google's exact cost;
  - give the customer their customer ID;
  - link Google's third-party guide in our site footer;
  - ~~hand the account over within 3 days~~: not on Google's current page (**unverified**).

  See also the [Google Ads terms](https://support.google.com/adspolicy/answer/54818).
- **Meta**: from 3 Feb 2027, show Meta's spend separately from our fees on request (confirmed in Developer Policies 10.6). Every network's rules: [ads-legal.md](ads-legal.md#the-networks-rules).

## Channels

Ranked by reach for small businesses × how first-party it can be × time to launch. "Build" is our engineering time; "calendar" includes the networks' approvals.

| # | Network | Verdict | Build | Calendar |
|---|---|---|---|---|
| 1 | Meta (Facebook, Instagram) | Yes, with conditions | ~2 weeks | 3–8 weeks |
| 2 | TikTok | Yes | ~1.5 weeks | 2–4 weeks |
| 3 | Snapchat | Yes, easiest | ~1 week | 1–2 weeks |
| 4 | Reddit | Yes, now | 1–2 weeks | now |
| 5 | Google Ads, YouTube | Yes, hardest access | 2–3 weeks | 1–3 months |
| 6 | Microsoft Advertising | Ask early | — | at Microsoft's discretion |
| 7 | LinkedIn | Ask first | 2–3 weeks | + approval |
| 8 | Paved (newsletters) | Small, now | — | now |
| 9 | X | Later | — | unknown |
| 10 | Pinterest | Lowest | — | 2–5 weeks |

Later: Spotify, Nextdoor, AdRoll, StackAdapt, EthicalAds. No: beehiiv, Carbon, Quora, Amazon, The Trade Desk, Product Hunt.

### 1. Meta (Facebook, Instagram)

- One ad account per founder company ([Developer Policy](https://developers.facebook.com/devpolicy/) 10.5), in our Business portfolio.
- The API creates at most 5 ad accounts; beyond that, the **2-tier model** (child business portfolios per client). Ask Meta.
- Each ad needs a Facebook Page.
- Billing: the parent portfolio pays; monthly invoicing needs a credit line.
- DSA fields `dsa_beneficiary` and `dsa_payor` go through the API; the founder doesn't have to act.
- Needs **Advanced access to `ads_management`** (App Review) and **Business Verification** of the BV.
- **Risk:** A restricted admin taints the portfolio. Jan's personal Facebook account is currently restricted (see TODO "Meta block"). So: a **separate portfolio** with an admin profile in good standing, and **system-user tokens** for the API.

### 2. TikTok

- The Business Center creates ad accounts for clients with a verified company registration: the founder needs a registered company.
- **Prepaid Business Center balance with auto-allocation** fits the wallet.
- EU ads show the advertiser and payer names.
- API for Business needs a developer registration; no published review time.

### 3. Snapchat

- The easiest. Ad accounts are created through the [Ads API](https://developers.snap.com/api/marketing-api/Ads-API/introduction) with `agency_representing_client=true`.
- One card funding source can be assigned to many ad accounts.
- Self-serve OAuth app; we found no review step (**unverified** that none exists).

### 4. Reddit

- The [Ads API](https://ads-api.reddit.com/docs/) is open, no approval.
- But ad accounts are created by hand in Business Manager: about 10 minutes of ops per founder.
- Cards, insertion orders or credit lines; no prepaid. Minimum $5 a day.
- Reddit is a VLOP under the DSA: extra duties from Jan 2027 (**unverified**).

### 5. Google Ads, YouTube

- The biggest intent reach.
- A manager account (MCC) creates client accounts through the API. New MCCs may get `CREATION_DENIED_INELIGIBLE_MCC`. 50 client accounts until $10k a month in spend.
- One payments profile can pay for many accounts.
- **Each founder business must pass Advertiser Verification** with its own documents. We can submit them in the Ads UI (about 5 business days, up to 30; no API). The founder only provides the documents. We declare ourselves an "agency".
- API access: developer tokens were retired in Sep 2026; access is per Cloud project. We need **Basic** access ([access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels)): brand verification of the project and one verified advertiser; there is a backlog.
- **Risk:** Since 31 Aug 2026 Google bans "programmatic proxies", including MCP servers that just re-expose Google Ads. Our design is different: the AI proposes, Firmkit checks, the founder approves, Firmkit calls Google. The application must present it as **our own agency tool**. Only Google's review settles it.
- Fee rules: see "Fee transparency" above.

### 6. Microsoft Advertising

- The **Aggregator** role is a true reseller: the founder needs no login, and spend rolls up to our payment method ([customer accounts](https://learn.microsoft.com/en-us/advertising/guides/customer-accounts)).
- Only by special request, through the account team or the Partner Program, plus invoice credit. At Microsoft's discretion for a young company. Ask early.

### 7. LinkedIn

- Development tier: up to 5 ad accounts, created by hand. Standard tier at LinkedIn's discretion ([increasing access](https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access)).
- Each ad account needs a Company Page (manual).
- **Risk:** Restricted use: "do not use individual profiles to manage multiple customers' accounts". Ask LinkedIn first.
- Apply with the Advertising API access form under the app's Products tab.

### 8. Paved (newsletter ads)

- An [API](https://docs.paved.com/), no monthly minimum; the network minimum is $50–200 a day. Small, but possible now.

### 9. X

- Ads API approval form, no published criteria or time ([X Ads API](https://developer.x.com/en/docs/x-ads-api)).
- Ads accounts are created on business.x.com plus a support ticket; funding not through the API. Later.

### 10. Pinterest

- Billing is added by hand per ad account in the web app. API upgrade 2–5 weeks ([apps](https://developers.pinterest.com/docs/getting-started/set-up-app/)). Lowest.

## Build plan (Claude)

### Phase 1: the network-agnostic core

- **Advertiser profile** per founder company: legal name, country, business registration or ID documents for the networks' verification, sanctions check. The company identity record (being built for domain purchases) gets a **documents** section (registration extract, ID) for the networks that need them.
- **Ads wallet rules**: cleared funds only, holds, caps (per campaign, company, platform; lower for new wallets), refunds of unused balance.
- **Campaign proposal card**: the founder approves budget, dates, creatives and targeting. Before the card: the banned-category and political check. At the first card of a consumer: the withdrawal waiver.
- **Adapter interface** per network: create account, create and pause campaign, sync spend.
- **Spend sync and a monthly report**: the network's cost and our fee shown separately.
- **Kill switch** per ad account and for the whole platform.
- **DSA fields** on every ad: on whose behalf, who paid.

### Phase 2: adapters, in the order the approvals come in

1. TikTok first if its access comes fastest, Snapchat second: the pilots.
2. Meta 2-tier.
3. Microsoft, then Google.

Reddit, LinkedIn, X and Pinterest are dropped: they need steps only we can do by hand (see "Scale to thousands").

### Fee

Proposal: **10% of ad spend**, the same as the sales fee. Jan decides.

## Open questions

1. ~~Accountant~~ and 2. ~~Lawyer~~: answered in [ads-legal.md](ads-legal.md) (the BV; VAT at spend; payor = the BV; the refund rule; draft terms).
3. TikTok: the Business Center's ad-account limit and the prepaid balance.
4. Snapchat: the Public Profile allowlist (or a shared profile) and the account cap.
5. Meta: 2-tier access, a credit line and Page creation.
6. Microsoft: the Aggregator role, and client identity verification by the client or inherited.
7. Google: Basic access for our approval flow (the "programmatic proxy" rule).

## Sources

- EU law: [UCPD 2005/29](https://eur-lex.europa.eu/eli/dir/2005/29/oj), [DSA 2022/2065](https://eur-lex.europa.eu/eli/reg/2022/2065/oj), [TTPA 2024/900](https://eur-lex.europa.eu/eli/reg/2024/900/oj), [EMD2 2009/110](https://eur-lex.europa.eu/eli/dir/2009/110/oj), [PSD2 2015/2366](https://eur-lex.europa.eu/eli/dir/2015/2366/oj), [VAT Directive 2006/112](https://eur-lex.europa.eu/eli/dir/2006/112/oj), [Reg. 282/2011](https://eur-lex.europa.eu/eli/reg_impl/2011/282/oj), [CRD 2011/83](https://eur-lex.europa.eu/eli/dir/2011/83/oj), [Directive 93/13](https://eur-lex.europa.eu/eli/dir/1993/13/oj).
- CJEU: [C-236/08](https://curia.europa.eu/juris/liste.jsf?num=C-236/08), [C-269/95](https://curia.europa.eu/juris/liste.jsf?num=C-269/95).
- Google: [Google Ads terms](https://support.google.com/adspolicy/answer/54818), [third-party policy](https://support.google.com/adspolicy/answer/6086450), [API access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels).
- Meta: [Developer Policies](https://developers.facebook.com/devpolicy/). TikTok: [API for Business](https://ads.tiktok.com/marketing_api/docs). Snapchat: [Ads API](https://developers.snap.com/api/marketing-api/Ads-API/introduction). Reddit: [Ads API](https://ads-api.reddit.com/docs/). Microsoft: [customer accounts](https://learn.microsoft.com/en-us/advertising/guides/customer-accounts). LinkedIn: [increasing access](https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access). Paved: [docs](https://docs.paved.com/). X: [Ads API](https://developer.x.com/en/docs/x-ads-api). Pinterest: [set up an app](https://developers.pinterest.com/docs/getting-started/set-up-app/).
- BV: [KvK](https://www.kvk.nl/), [Holdwise](https://www.holdwise.nl/). Wix: its refund policy page for ads (not linked).
- Per-network details not in the pages above (account limits, review times, the Meta 2-tier model, the Google proxy rule and token retirement dates, Meta's Feb 2027 rule) come from the research reports and are **unverified** until each network confirms.
