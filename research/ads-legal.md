# Paid ads: legal, tax and network rules

Decisions of 7 December 2026, from three research notes (a tax adviser's view, a lawyer's view, the networks' own terms and fraud rules). Not a substitute for an adviser: **unverified** marks what no primary source confirmed. Background and channels: [ads.md](ads.md). What is built: [ads-build.md](ads-build.md). Draft texts (terms, privacy, card, email), not live: [ads-terms-draft.md](ads-terms-draft.md).

Entities: **W** is the Dutch sole proprietorship that runs OpenPolsia and Firmkit and is the contracting party of the platform today. **The BV** is the owner's separate Dutch BV (`ADS_PAYOR`); it runs the ads.

## Short answer

1. **Now:** the BV sells ads. Its own terms section, its own Stripe account, its own **ad balance per company** (apart from W's usage wallet). No VAT at top-up; VAT on a monthly invoice for what ran. W licenses the platform to the BV for an arm's-length fee.
2. **Later:** move the whole platform to the BV (one entity, one Stripe, one wallet), with a one-off tax adviser for the transfer.
3. **Ad balance refunds** (repayable-funds rule): money is reserved per approved campaign. Unused money goes back, to the original payment method, only within 14 days of a top-up, when the contract or ads service ends, when we refuse or stop the service, or after our error. No cash-out on demand, a balance cap, no interest.
4. **Networks:** every network wants **one ad account per advertiser**. The shared accounts (Google 615-454-2647, Meta `act_377489783302502`) carry only Firmkit's own ads (done in #269: `ADS_SHARED_ACCOUNT_COMPANY`).
5. **UK and Swiss consumers:** no ads; business customers only there (VAT from the first sale).
6. Nothing in Dutch or EU law blocks the model. The gates are the structure, the card's consumer mechanics, the political-ad declaration, sanctions screening and each network's approval.

## Structure

- **Who sells what.** W: the platform (subscription, usage wallet, sales fee). The BV: the ad service, bought in its own name on its own ad accounts and resold as one advertising service (principal, VAT Directive art. 28). The founder's business is the advertiser; it has no contract with a network.
- **Money flow.** Founder → the BV's Stripe (top-up of that company's ad balance, no VAT) → reservation per approved campaign (cap = spend + 10% + VAT) → the BV pays the networks with its own card → month end: the BV's invoice (spend + 10% fee as two lines, VAT by customer status), paid from the balance → unused reservation back to the balance.
- **Why not W's wallet.** If W collects and the BV spends, W's wallet pays another person: e-money or money remittance (EMD2 art. 2(2); PSD2 Annex I(6)), and for VAT W becomes the seller (Reg. 282/2011 art. 9a). W's wallet is also taxed at top-up as an SPV; ads would break that. **Never let one wallet pay both entities.**
- **Stripe.** A separate Stripe account in the BV's name (option A). Direct charges on a BV connected account of W's platform also work (A′, **unverified** with Stripe); destination charges don't (they make W the merchant). Stripe Tax: NL registration, EU small-seller option, tax-ID collection with VIES, tax code `txcd_10701000` (not `txcd_20060002`). Tell Stripe in writing that the balance funds an ad-management service ([restricted businesses](https://stripe.com/legal/restricted-businesses): stored value "may be subject to limits").
- **W ↔ BV fee agreement.** One page: W provides the platform, AI tooling and hosting for the ads business. Fee: cost + 5–10% of the platform costs that ads use, or a fixed 20–30% of the BV's 10% fee. W invoices monthly or quarterly with 21% VAT (neutral: W 1a, the BV 5b). Keep the calculation with the books. Overpaying W is a disguised dividend for the BV (Wet Vpb art. 10). No fiscal unity.
- **Later move (option D).** Contract takeover needs notice: 30 days (terms §16), a refund to anyone who objects, balances moved as they stand (BW 6:159; allowed against consumers because they can end at any time, 6:236(e)). Moving W into a new BV can be tax-neutral (*geruisloze omzetting*, Wet IB art. 3.65); selling to the existing BV taxes the goodwill. Ask a tax adviser once.

## VAT and filings

- **Classification:** one supply, an advertising service (art. 59(b)); for consumers also an electronically supplied service while it runs automated (Reg. 282/2011 Annex I 3(h)). Keep human review to exceptions, not a step in every campaign.
- **Rates:** NL customers 21%. EU businesses with a valid VAT number: reverse charge ("btw verlegd"). EU consumers: 21% Dutch VAT until the BV's cross-border B2C sales pass €10,000 a calendar year, then OSS at the customer's rate. Non-EU: no Dutch VAT, not in the return.
- **Timing:** the balance is a refundable deposit for supplies not yet identified, so **no VAT at top-up** (CJEU *BUPA* C-419/02, *DSAB* C-637/20). Top-up gets a receipt ("Deposit to your ad balance. VAT is invoiced monthly on use"). The restricted refund rule keeps this: the founder can still recover the unused balance by ending the ads service.
- **Invoice** by the 15th of the next month (art. 34g Wet OB): sequential number, date, both parties' names and addresses, the BV's KvK and VAT number, the customer's VAT number if reverse-charged, "Advertising services, [period]: network media $X; management fee 10% $Y", net, rate, VAT, **the VAT amount in EUR** at the ECB rate on USD invoices (art. 230). Reverse charge: "btw verlegd / VAT reverse charge". Non-EU: "VAT not applicable: place of supply outside the EU".
- **VIES:** check each VAT number with the BV's own number as requester; store the consultation number. Re-check quarterly. Invalid: charge as a consumer.
- **Network invoices** (reverse charge to the BV): Google, Meta, Microsoft (Ireland) → rubriek 4b; Snap (Snap Group Limited, UK) → 4a; TikTok IE or UK, **unverified**. Give every network the BV's VAT number before the first spend.
- **Outside the EU:** UK £0 threshold and Switzerland CHF 100k *worldwide* turnover (gross ad spend counts) → business customers only there. Norway NOK 50k, Australia A$75k, Canada C$30k, Washington state $100k: watch Stripe Tax's threshold monitoring. Digital services taxes: ignore.
- **Corporate tax:** the BV books gross revenue (spend + fee) when ads run; an unused balance is a liability. 19% to €200k, 25.8% above.

**Each month:** per company an invoice for the month's spend + fee by the 15th; reconcile network invoices with what was charged; pay refunds due.
**Each quarter** (by the end of the following month):
- [ ] Dutch VAT return: 1a (NL, and EU consumers below €10k), 3b (EU businesses, period the ads ran), 4a (Snap), 4b (Google, Meta, Microsoft), 5b (input VAT, W's invoice).
- [ ] ICP listing per EU customer VAT number; total equals 3b.
- [ ] EU B2C cross-border total vs €10,000; register for OSS before crossing it, then file OSS quarterly (nil returns too, ECB rate of the quarter's last day, records 10 years).
- [ ] Stripe Tax thresholds: UK, CH, NO, AU, CA, WA.
- [ ] W's platform-fee invoice to the BV.

## Payments law

- **The BV's balance is fine:** a balance that only its issuer accepts, for its own services, is not e-money, and the BV needs neither the limited-network nor the commercial-agent exclusion (both narrowed by PSR/PSD3). So PSR doesn't touch it.
- **Repayable funds (Wft art. 3:5)** is the real risk: an idle balance withdrawable on demand looks like a deposit. A reservation for an approved campaign is "a prepayment for a concrete purchase" ([DNB](https://www.dnb.nl/voor-de-sector/open-boek-toezicht/thema-s/vergunningaanvraag-en-notificatie-markttoegang/opvorderbare-gelden/)), so it isn't.
- **The refund rule** (replaces "refund on request" in ads.md): refunds only (1) within 14 days of a top-up, (2) when the contract or ads service ends, by either side, (3) when we refuse or stop the service, (4) after our error; always to the original payment method, paid within 14 days. Plus: no cash-out, no interest, no transfers between users or companies of different owners, no top-ups by third parties, a cap of **$5,000** held per founder account across its companies.
- **Before scaling:** ask DNB for a scope ruling (*reikwijdteoordeel*, to DNB's market-access desk, about 4 weeks). This file is its basis. If DNB disagrees: charge each campaign's cap at approval and refund the unused part (no idle balance).
- **Wwft: not applicable** (not a financial undertaking or listed profession).

## Consumers

- Most founders are traders: a contract for a business, even a future one, is not a consumer contract ([Benincasa C-269/95](https://curia.europa.eu/juris/liste.jsf?num=C-269/95)). Still, everything must hold against a consumer; if not, the withdrawal period runs 12 months longer and the consumer owes nothing for ads that ran (BW 6:230o(2), 6:230s(5)).
- **Consumer mechanics** for every company whose identity has no registration number (no KvK, VAT or company number):
  - per campaign (each is its own contract) an unticked, required box: "Start now … if I withdraw while it runs, I pay for what ran"; the right ends only when the campaign has **fully** run (6:230v(8), 6:230p(d));
  - the button "Confirm and pay up to $X" (otherwise voidable, 6:230v(3));
  - a confirmation on a durable medium at approval with the withdrawal information and model form (6:230v(7));
  - top-ups: 14 days to withdraw the unused part;
  - balances that expire are refunded, not forfeited.
- **Every founder** declares on the card that the ad is for their business (the *Gruber* defence).
- **Unfair-terms drafting:** separate business and consumer clauses (no blue-pencilling, C-618/10). Current terms §17 (one court for all) is **void against consumers** (6:236(n)); §15 (one liability clause "except where the law doesn't allow") falls whole. Fixes in [ads-terms-draft.md](ads-terms-draft.md).
- Law: Dutch, with "you keep the protection of your home law" (Rome I art. 6; *VKI v Amazon*). Courts: Rechtbank Noord-Nederland for businesses; for consumers the courts the law makes competent.

## Ad content and liability

- The BV is a co-advertiser: a "trader" under the UCPD (art. 2(b)) and one who "laat openbaar maken" (BW 6:194); if the skill shapes the text, it carries the burden of proof too (6:195). Not excludable towards third parties.
- So: founder warranties (truth, rights, law where it runs, not banned, not political) and an indemnity for claims caused by **their** breach (business: plus our legal costs; never for our own fault).
- Liability: business, capped at 12 months of ad payments, no indirect loss, never for intent or deliberate recklessness; consumers, as the law provides. Overspend above the cap is always ours (built).
- Trademarks: the founder uses the sign (*Winters*, *Daimler*), but injunctions against the BV remain possible: no competitors' marks unless owned, licensed or a lawful comparison.
- AI creatives: no real, identifiable people without consent, no look-alikes; disclose realistic AI people or scenes (AI Act art. 50(4), from 2 Aug 2026, **unverified** for later amendments).
- Banned list (extend `notRestricted`, the `run-ads` skill and evals): political and social-issue, gambling, medicines and medical devices, health and weight-loss claims, financial products, credit and crypto, tobacco, e-cigarettes, alcohol, weapons, adult content, dating and escort. Job, housing and credit ads: 18+ with no other age limit. Prompt rules and evals, not detectors.
- Takedown: a notice channel; pause within 24 hours of a credible complaint, then decide and tell both sides. Approval records (spec hash) kept 7 years.

## DSA and TTPA

- DSA art. 26/39 bind the networks; we give them true data. **Beneficiary** = the founder's business (or the founder's own name without a company). **Payor** = the BV (built: `ADS_PAYOR`). The large networks publish ad, names and targeting in their ad libraries for a year after the ad last runs: say so on the card and in the privacy notice.
- **TTPA art. 7(1)** ([Reg. 2024/900](https://eur-lex.europa.eu/eli/reg/2024/900/oj)): we must ask the sponsor to declare whether an ad is political. The AI's `notRestricted` isn't enough: the founder declares it on the card. We ban political ads worldwide.
- No targeting by special-category data or proxies; `ageMin` ≥ 18 always; nothing aimed at children.
- W as host of founders' landing pages: DSA art. 16 needs a notice form (not just an email address). Ads will send traffic there: fix it with the ads.

## GDPR

- v1: no customer lists, pixels or conversion APIs. Measurement stays W's cookieless counts with `?ref=`. No cookie consent or DPA needed for ads.
- The BV is controller for ads data (identity, campaigns, numbers, sanctions checks, complaints); networks are separate controllers. Privacy-notice additions: [ads-terms-draft.md](ads-terms-draft.md).
- Identity documents: verified **at the network's own link** where possible. If we must hold one: BSN blacked out, deleted after verification (at most 30 days), access logged (UAVG art. 46).
- Later: customer lists → the BV is processor (art. 28 terms); pixels → joint controllers (*Fashion ID*) and consent before loading (Tw 11.7a). Not before both are written.

## Sanctions and KYC

- Reg. 269/2014 (asset freeze) and Reg. 833/2014 art. 5n(1)(d) (**advertising** services to Russian entities) apply strictly; no intent needed for the lesser offence. Stripe also bars advertising services to anyone in Russia.
- Block by billing, IP and identity country: Russia, Belarus, Iran, North Korea, Syria (**unverified** current status), occupied regions of Ukraine.
- Screen the founder, the business and its known owners against the EU, UN, UK and US (OFAC SDN) lists: at the first campaign, at every launch, and daily on list updates. A possible match: pause and a human decides (GDPR art. 22). A true match: freeze, no refund, report. Records 5 years.
  - **Interim (Claude, 8 Dec; Jan confirms):** the EU, UN and UK lists are required for a launch (they bind a Dutch BV). OFAC's servers refuse Cloudflare, so OFAC is best-effort: pushed from outside Workers (`scripts/ofac-push.mjs`), screened whenever loaded, and an admin gets a daily "OFAC list stale" email once the copy is older than 7 days. Alternatives: a relay outside Cloudflare, or a paid screening API.
- KYC before the first campaign: reuse a verified Stripe Connect person if the founder has one (evidence, not a guarantee); otherwise [Stripe Identity](https://docs.stripe.com/identity) (document + selfie). 18+; for founders without a company the ID name is the advertiser name. A stated company: check the registry and match the ID holder as director or owner.

## The networks' rules

| | What we must do or disclose |
|---|---|
| **Google** ([third-party policy](https://support.google.com/adspolicy/answer/6086450), [transparency](https://support.google.com/adspolicy/answer/16489093)) | One client account per advertiser. Answer "agency = yes". The founder's own identity through **their own client payments profile** (a Google account), never the BV's documents ("misrepresenting identity"). Fee in writing before the first purchase and on every invoice. Monthly report per account: Google's exact cost without our fee, clicks, impressions, apart from other networks. Customer ID on request. Most founders spend under $1,000 a month, so the [third-party guide](https://support.google.com/adspolicy/answer/9457109) is linked in our **site footer** and emailed at each first sale. API: present the flow as our own agency tool (the "programmatic proxy" ban, [API policy](https://support.google.com/adspolicy/answer/6169371)). "Hand over within 3 days": not found, **unverified**. |
| **Meta** ([Developer Policies](https://developers.facebook.com/devpolicy/) 10.5–10.8) | One ad account per advertiser (2-tier child portfolios for scale and containment). Bind founders to Meta's terms. **From 3 Feb 2027, on request:** spend apart from our fee, the fee structure, campaign settings in Meta's terms; Meta reporting apart from other publishers; end advertisers on request. Data of one advertiser never used for another (the AI doesn't learn across founders). Business Verification of the BV; individuals verify themselves; payer = the BV. A clean admin profile and system users. Prepaid funds on a disabled account may be forfeited: pay by card. |
| **Snapchat** ([Business Services Terms](https://www.snap.com/terms/business-services)) | **Written approval to resell** (3(a)(iv)) before founders' ads; the "as principal" clause 4(c) fits us. `agency_representing_client=true` on every account (built); France: `client_paying_invoices` and client metadata. Advertiser identified in the ad. Prepay is non-refundable: use the BV's card or a line of credit. |
| **Microsoft** ([Agreement](https://about.ads.microsoft.com/en-us/resources/policies/microsoft-advertising-agreement)) | Aggregator role by request. Advertiser identity verification per account (30 days, EEA). "Obfuscation of advertiser or payer identity" and a new account after suspension are egregious. Domain-level landing-page blocks: prefer founders' own domains. |
| **TikTok** ([agency Business Center](https://ads.tiktok.com/help/article/getting-started-agency-business-center?lang=en)) | One ad account per client; bind clients to the Commercial and Advertising Terms; political ads banned; registered companies only (**unverified**). Prepaid Business Center balance by bank transfer (refundable, frozen on suspension). Suspended agency accounts can't create or fund new accounts. |

All five: a new account for someone a network suspended is circumvention, and then **we** circumvent. One BV card on each network now; invoicing or credit lines after 6–12 months of history.

## Fraud rules

- **Money:** card disputes run 120 days or more; SEPA Direct Debit 8 weeks (13 months unauthorised); iDEAL | Wero and EUR bank transfers can't be charged back. So ad money comes first from iDEAL, Wero and bank transfer. No SEPA Direct Debit, no prepaid cards.
- **Card exposure cap** (card-funded ad spend of the last 120 days): €50 for a new founder; €250 after 60 days without a dispute; €1,000 after 120 days and €500 settled spend. Only 3DS on-session top-ups; off-session auto-recharge only at the top tier.
- **Limits that rise with history:** Tier 0 not verified: nothing. Tier 1 (ID + sanctions OK): €20 a day per company, €200 open per founder. Tier 2 (30 days, €150 settled spend, no strikes or disputes): €75 / €750. Tier 3 (90 days, €1,000 settled): €200 / €2,000 (today's maximums). A dispute, a suspension or 2 disapprovals in 7 days → Tier 0 pending review.
- **Automatic stops** (all the founder's campaigns, every network): a network warning or suspension; 2+ disapprovals in 7 days; a Stripe early fraud warning or dispute; a sanctions hit; a landing-page change; spend over 1.5× the daily budget; a card, ID or device shared with a banned founder; more than 3 cards tried in 24 hours.
- **On a dispute:** pause everything, freeze the reservations it funded, stop auto-recharge, keep the network accounts (paused) as evidence, answer with the card (spec hash, IP, time), the 3DS result and the delivery report. Fraud or a lost dispute: Tier 0 and a person-level ban.
- **Person-level ban:** a suspension follows the human (ID, card fingerprints, emails, devices) across all their companies. Our own suspension rate per network: alert at 1% of founder accounts, stop new founders there at 2%.
- **Landing pages:** only the company's own site or verified domain (built: `ownLanding`); snapshot at approval; a material change while running pauses the campaign and re-checks it (cloaking is egregious everywhere).

## Before the first real euro

`ADS_LIVE` stays off until every box is ticked.

**Jan**
- [ ] The BV: VAT number confirmed (NL870221140B01, valid in VIES 8 Dec 2026), ads activity on its KvK registration (SBI 73.11, **unverified**), a bookkeeping ledger with the accounts in the VAT checklist.
- [ ] The BV's own Stripe account with Stripe Tax as above; a written note to Stripe about ad resale, and the question whether top-ups are "stored value" for Visa's 3DS liability shift.
- [ ] Sign the one-page W ↔ BV platform agreement and pick the fee method.
- [ ] Network billing profiles in the BV's name with its VAT number; the BV's credit card on Google, Meta and Snap (TikTok: prepaid by bank transfer).
- [ ] Approve the texts in [ads-terms-draft.md](ads-terms-draft.md); send the 30-day notice for the changes to the existing terms.
- [ ] Networks: Snap's written resale approval; Meta Business Verification of the BV and 2-tier with a clean admin; Google Basic access with the flow described; Microsoft aggregator; TikTok account limit.
- [ ] Choose the address for ad complaints and withdrawals.

**Claude**
- [ ] Prompt rules and evals in `run-ads`: the extended banned list, political and issue ads, claims, trademarks, realistic people.
- [ ] After approval and notice: put the drafts into `/terms` and `/privacy`, and the third-party guide link in the footer.
- [ ] Draft the DNB scope-ruling letter from this file, to send before ads open beyond a few founders.
- [ ] Each month and quarter: the invoices and the figures for the VAT return, ICP listing and thresholds above.

**Product code:** everything in "Product changes" below.

## Product changes

Code: `src/capabilities/ads/`, `src/mcp/pages/mcp-consent.ts` (`adsApprovalPageHTML`), `stripe-approval-link.ts`, migrations `0081_ads.sql`, `0082_ads_suspensions.sql`.

- [x] **Ad balance per company, held by the BV**, instead of reserving from W's usage wallet: a ledger like the wallet's (top-up, reserve, release, monthly invoice, VAT, refund), in USD (EUR for EU customers later), cap $5,000 per founder account. New migration, additive.
- [x] **The BV's Stripe:** env `ADS_STRIPE_SECRET_KEY`, `ADS_STRIPE_WEBHOOK_SECRET` (own webhook path), `ADS_STRIPE_TAX`; the seller's name, KvK, VAT number and address as constants beside `ADS_PAYOR`. Top-ups by Checkout with no tax; monthly Stripe invoice "paid out of band" with `txcd_10701000`, fee as its own line.
- [x] **Refunds** only in the four cases, to the original payment method; none on a sanctions match.
- [x] **Card wording:** seller named; "for [advertiser] · paid for by [BV]" and the ad-library notice; the price incl. VAT; button "Confirm and pay up to $X"; remove "the right of withdrawal ends once it starts".
- [x] **Declarations box** (always, required, unticked): own business, true, rights, **not political** (TTPA art. 7), not banned, job/housing/credit 18+, **not sanctioned**, not established in Russia or Belarus. **Consumer box** per campaign when the identity has no registration number. Both enforced in the POST handler and stored with the approval.
- [x] **Confirmation email** at approval: the card's lines, declarations, consent, withdrawal information and model form, the terms link.
- [x] **KYC before the first campaign:** reuse a verified Stripe Connect person, else Stripe Identity; 18+; name match.
- [x] **Sanctions:** country blocks (billing, IP, identity) and list screening at first campaign, each launch and daily; a possible match pauses and goes to an admin.
- [x] **Limits that rise with history** (tiers 0–3) on top of `ADS`; **funding rules:** only iDEAL, Wero and bank transfer money without limit; card-funded spend within the exposure cap; no SEPA Direct Debit or prepaid cards.
- [x] **Landing snapshot** at approval; a material change while running pauses the campaign.
- [x] **Automatic stops** as listed, and the dispute handler (`charge.dispute.created` on the BV's account).
- [x] **Suspended-person ban:** extend `ad_suspension` from company and owner (#269) to the person's ID, card fingerprints and email.
- [x] **Shared accounts only for Firmkit:** done (#269); keep founders off them until each network gives per-company accounts.
- [x] **Banned list** in `notRestricted`'s message extended; `ageMin` forced to 18 for job, housing and credit ads.
- [x] **Notice channel** for ads and hosted pages (a form with DSA art. 16(2)'s fields), with a pause within 24 hours and a decision to both sides.
- [x] **Reports:** network cost apart from the fee, per network (Google, Meta); customer or account id on request.

## Open risks

1. **Repayable funds:** low to moderate with the refund rule; the DNB scope ruling settles it.
2. **ESS or plain advertising** for EU consumers: no case law on AI-run resale; matters only above €10,000.
3. **Receipt instead of VAT invoice for business top-ups** (art. 34c(1)(e) Wet OB): ask a Dutch adviser once.
4. **Art. 9a Reg. 282/2011:** W's MCP "authorises" the campaigns; the BV's own terms, charge and invoices name it as supplier. Worst case shifts VAT between two Dutch entities of one owner; the later move removes it.
5. **Network approvals:** Google's proxy rule, Snap's resale approval and shared Public Profile, Meta 2-tier, Microsoft aggregator, TikTok for individuals. Each is a gate, not a law.
6. **Unverified billing entities** (Google, Meta, TikTok): check each first invoice.
7. **Stripe:** EUR VAT on USD invoices, a sister company as connected account, moving the account to the BV later.
8. **Non-EU consumer law** (US states, Australia) not analysed; small amounts and the refund rule keep it small.
9. **Shared domain:** a network may block a whole domain for one bad site; prefer founders' own domains for ads.
10. **PSR/PSD3** final text and the AI Act art. 50 date: check when published.
