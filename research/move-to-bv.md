# Moving the business from W to the BV

Plan of 8 December 2026. Decision (Jan, 8 Dec): everything that W runs today (OpenPolsia and Firmkit: terms, subscriptions, usage wallet, platform fee, Stripe, accounts) moves to the BV; no fee split between them after the move. Ads are in the BV from day one ([ads-legal.md](ads-legal.md)). **W** is the sole proprietorship (KvK 64843769), **the BV** the owner's BV (100% owned, founded 9 Nov 2026). Not a substitute for an adviser: **unverified** marks what no primary source confirmed.

## Short answer

1. **Dates.** Economic transfer date **1 January 2027** (from then the business runs for the BV's account); civil switch **1 February 2027, 00:00 CET** (the BV becomes the contracting party, Stripe account, controller). Everything is prepared by 31 January.
2. **Tax route: sell the platform to the BV** (*ruisende inbreng* / asset deal) at a market value the adviser documents. With little goodwill, the income tax is small, there's no ruling, no 3-year share lock, and the BV gets a step-up it can amortise. Geruisloze omzetting (art. 3.65 Wet IB) only if the adviser values the goodwill high **and** W has no other activity.
3. **VAT:** no VAT on the transfer (art. 37d Wet OB, transfer of a going concern). The BV uses its own VAT number from 1 Feb; W files its last return and deregisters (or keeps its other activity).
4. **Customers:** one email by **22 December** that combines the pricing change, the ads terms and the move (30 days' notice, terms §16), plus a new transfer clause. Objectors get unused wallet credit back. Balances move as they stand.
5. **Stripe: keep the same account and change its legal entity** to the BV through Stripe Support. That keeps the Connect platform, every Express account, subscriptions, saved cards, webhooks and keys. A new account is the fallback only: it would force every founder to re-onboard Connect.
6. **Other accounts:** almost all of it is billing details (Cloudflare, Resend, Anthropic, OpenAI) plus the domain registrant. Google Cloud needs a new billing account (a payments profile can't change type). Twilio and the ad networks are already the BV.
7. **The W ↔ BV ads fee agreement** covers December 2026 only. From 1 January everything is for the BV's account.

## 1. Tax

**Income tax: three routes**

| Route | What happens | Fits us? |
|---|---|---|
| **A. Sale (ruisend / activa-passiva)** | W sells the platform (brands, domains, code rights, contracts, Stripe account, customer base, wallet liabilities) to the BV at market value. W pays income tax on the gain (*stakingswinst*): goodwill plus hidden reserves, less 12.7% MKB-winstvrijstelling and, only if W stops entirely, the €3,630 stakingsaftrek (once in a lifetime). The BV books the price as its cost and amortises goodwill. The price can stay owed as a loan from the owner, repaid later tax-free. | **Yes, recommended.** Young business, a handful of paying companies, open-source code: the goodwill is small, so the tax is small. Works for a part of W, too. |
| **B. Geruisloze omzetting (art. 3.65 Wet IB)** | No tax now; the BV takes over the book values and the hidden claim. Needs a request to the inspector and a decision with the standard conditions: the **whole** enterprise, against shares, no sale of shares within 3 years. An existing BV is allowed only if it has no activities or activities "in the same line", and the owner was already its sole shareholder. | Only if the adviser values the goodwill high **and** W has no other activity. Paperwork (notary deed for the share issue, request, conditions) outweighs a small tax bill. |
| **C. Start new in the BV, let W wind down** | Customers, brands and code still go to the BV, so W's goodwill passes anyway. That is taxed as stakingswinst at market value, or as an informal capital contribution, but now without a documented price. | **No.** Route A done badly. |

- **Does W have other activity?** (consulting, other clients.) If yes: route A for the platform part only; W stays for the rest. Jan to confirm first, because it decides the route.
- **Timing:** sign a *voorovereenkomst* (or a one-sided *intentieverklaring*) **before 31 December 2026**: "W transfers the platform to the BV as of 1 January 2027; until delivery W runs it for the BV's account and risk." Send it registered by post with the Belastingdienst's *Geleideformulier voorovereenkomst of intentieverklaring*. Signed before the date, it needs no retroactive effect. If it slips into January: retroactive effect up to 3 months is allowed for a ruisende inbreng (Beleidsbesluit 2026, conditions a–f). Whether that besluit covers a sale to an **existing** BV: **unverified**, adviser.
- **Valuation:** a short memo by the adviser (revenue, MRR, churn, costs). Keep it with the books: the inspector checks the price. Too low shifts profit to the BV; too high is a disguised dividend.
- **The BV's corporate tax** starts on the platform's profit from 1 January 2027: 19% up to €200k (see [ads-legal.md](ads-legal.md)).
- **If the BV also holds other assets**, ask the adviser whether the platform belongs in a separate operating BV under it, to keep the platform's liabilities away from them. One question, before the deed.

**VAT**
- Transfer of the whole platform, or an independent part of W, is not a supply (art. 37d Wet OB); the BV steps into W's VAT position for it. No VAT on the price. The sale contract says so.
- From 1 February the BV invoices with **its own VAT number**. W invoices up to 31 January under its own number (the 1 January date is for income tax only; VAT follows who contracts).
- W: last VAT return for Q1 2027 (due 30 April 2027), then deregistration if W stops (KvK passes it to the Belastingdienst). W does **not** register for OSS.
- The BV: VAT number (already requested for ads); Stripe Tax registration NL. EU consumers: Dutch VAT until the BV's cross-border B2C sales pass €10,000 a year, then OSS (register before crossing it). Whether W's earlier sales count toward the BV's threshold after a going-concern transfer: **unverified**, adviser.

**KvK**
- The BV: add the platform activity and the trade names **OpenPolsia** and **Firmkit** (online form, Jan). W: remove them, or deregister W entirely after the last VAT return.

**Who does what**
- **Adviser** (one-off, fixed fee): route and valuation, the voorovereenkomst, the sale contract with the asset list, the 1 January date, W's income tax return for the year of transfer, the OSS threshold question.
- **Jan:** confirm W's other activity, sign and post the voorovereenkomst, KvK changes, all account changes in section 4.
- **Notary:** only for route B (share issue). Route A needs none.

## 2. Customers

- **Law.** Moving a contract needs the customer's cooperation (art. 6:159 BW); moving a debt, such as wallet credit, the creditor's consent (6:155). Advance consent in general terms is black-listed against consumers (6:236(e)), **except** "if the transfer is in connection with the transfer of an enterprise" or the customer can end the contract at any time. Both are true here, so a transfer clause is valid against consumers too.
- **Terms.** Add to §16 (or a new §): "We may transfer this contract, with your credit and data, to a company that takes over the service. We tell you at least 30 days before; you can end the contract before then and get unused credit back." Change §1 and §18 to the BV.
- **Privacy.** The BV becomes controller (and processor for founders' apps). The notice says so; the legal basis for moving the data is the contract and our legitimate interest in transferring the business (GDPR art. 6(1)(b), (f)).
- **One email, by 22 December,** to every account holder (paying or not), from the brand they signed up on. Three blocks:
  1. the pricing change ([pricing-change-email.md](pricing-change-email.md)), if it hasn't gone out already;
  2. the ads terms ([ads-terms-draft.md](ads-terms-draft.md));
  3. the move: "From 1 February 2027, [BV] runs Firmkit and OpenPolsia instead of W. Same service, same people, same prices, same Stripe page. Your plan, your credit and your companies move as they are. Invoices from then on name [BV]. Don't want this? Cancel before 1 February and we refund your unused credit."
- **Explicit OK (cheap, strongest for consumers):** a one-line notice in the dashboard with an OK button, stored with a date. Not required for businesses.
- **Wallet balances** move as they stand; the sale contract makes the BV take over the wallet liability and W hands over the matching money (or the price drops by it). Expiry dates stay.
- **Founders' own legal pages** that our `launch` skill wrote name "OpenPolsia (W, Groningen)" as their host: Claude lists those companies and proposes the fix on a card to each founder.

## 3. Stripe

| | Path A: change the entity of the existing account (**recommended**) | Path B: move to a BV account |
|---|---|---|
| How | Stripe Support confirms what changes; then the account settings get the BV's legal name, KvK, VAT number, business type, representative, bank account, descriptor and public details ([Stripe](https://support.stripe.com/questions/transfer-a-stripe-account-to-a-different-entity-due-to-a-business-sale-or-acquisition)) | A new platform account in the BV's name (or the BV's ads account) |
| Connect (Express accounts) | Stay; nothing for founders to do | **Can't move**: Stripe doesn't change or move existing connected accounts; every founder re-onboards ([Stripe](https://docs.stripe.com/connect/configuration-migration-guide)) |
| Customers, saved cards | Stay | Self-serve copy: same customer ids, new payment method ids ([Stripe](https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve)) |
| Subscriptions | Stay | Recreated with the Billing migration toolkit ([Stripe](https://docs.stripe.com/billing/subscriptions/import-subscriptions-toolkit)) |
| Webhooks, keys, prices, Stripe Tax | Stay (Stripe Tax: re-enter the BV's registration) | All new; env vars change |

- **Ask Stripe this week** (Claude drafts): "Our Dutch sole proprietorship (platform account acct_…) is transferring its business to a Dutch BV with the same owner on 1 February 2027. Can we change this account's legal entity and business type from sole proprietorship to the BV, keeping the account, its Connect platform and its Express connected accounts? What will you need, and does it trigger re-verification or a pause in payouts?" Whether a sole-proprietorship account can switch business type in NL: **unverified** until Stripe answers.
- **On the switch day (path A):** pay W's Stripe balance out to W's bank first; then the BV's bank account for payouts; legal name, tax ID and business type as Stripe enables; public business name and support details; statement descriptor (keep FIRMKIT); a **new invoice number prefix** so the BV's invoices run as their own series; Stripe Tax head office and registrations under the BV's VAT number; Connect platform profile and branding. Add the account to the BV's Stripe organization next to the ads account.
- **Ads account:** keep it separate for now (its own ad balance and webhook, already built). Folding it into the platform account later is optional.
- **If Stripe says no (path B):** run W's account and the BV's in parallel for a month. New sign-ups on the BV; copy customers and cards; recreate subscriptions with the same billing dates (`billing_cycle_anchor`); a re-onboarding email per founder with Stripe's networked onboarding. W's account keeps only the old Express accounts until each founder has moved, then closes. Only then does it need a W↔BV agency agreement for that month.

## 4. Accounts and vendors

| Account | Today | What changes |
|---|---|---|
| Cloudflare: main account (workers, D1, R2, zones), "Firmkit AI" (registrar, AI Gateway, `411eaaa6…`), Realtime (`080fd9e0…`) | Owner's login, W's billing | **Billing only:** company name, address, VAT number and card per account ([docs](https://developers.cloudflare.com/billing/update-billing-info/)). No move of resources. Super admin stays the owner. Assignment terms of the self-serve agreement: **unverified** |
| Domains openpolsia.com, openpolsia.app, firmkit.cc, firmkit.cloud, firmkit.dev | Registrant: owner or W (**unverified**) | Registrant organization → the BV: a Change of Registrant with an approval email; tick **"Do not apply 60 day transfer lock"** ([docs](https://developers.cloudflare.com/registrar/account-options/domain-contact-updates)). Listed in the sale contract |
| Domains bought for founders | Registrant: the founder or client | Nothing |
| Stripe platform | W | Section 3 |
| Stripe ads account | The BV | Nothing |
| Twilio (phone, business profile) | The BV | Nothing |
| Ad networks (Google, Meta, Snap, Microsoft, TikTok) | The BV | Nothing |
| Resend | W's billing | Billing details and VAT number → the BV (**unverified** whether self-serve) |
| Google Cloud (OAuth clients, YouTube scopes) | Owner's payments profile | A payments profile can't change type ([docs](https://docs.cloud.google.com/billing/docs/how-to/modify-billing-account)): a **new Cloud Billing account** on an Organization profile of the BV; link the projects to it. The OAuth clients and their verification stay in the same project |
| Anthropic, OpenAI (API keys, AI Gateway) | W or owner | Billing name and VAT number → the BV. OpenAI publisher verification for the ChatGPT app (not done yet): verify **the BV as a business**, not W |
| Store and directory listings | "W (sole proprietorship …)" ([submissions.md](submissions.md) §5) | Company name → the BV where the form shows it; pending reviews: update the text |
| GitHub (`janwilmake/openpolsia`), social developer apps | Owner's personal accounts | Can stay. Change the organization fields where an app shows them |
| Bank | W's account gets Stripe payouts | The BV's account for payouts from 1 Feb |
| Email addresses (support@firmkit.cc, the owner's address) | | Stay |

## 5. Step plan

**By 13 December**
- Jan: confirm whether W has other activity; book a tax adviser and send them this file.
- Jan: send Stripe the question above; Claude drafts it.
- Claude: draft the combined email and the terms and privacy changes (texts only, for approval).

**By 22 December**
- Adviser: route and valuation; draft the voorovereenkomst.
- Jan: approve the combined email; Claude sends it (dates: move 1 Feb 2027). KvK: activity and trade names on the BV.
- Jan: sign the W ↔ BV ads platform agreement, limited to December 2026.

**By 31 December**
- Jan: sign the voorovereenkomst and post it registered with the geleideformulier.

**By 22 January**
- Adviser: sale contract with the asset list (brands, domains, code rights, contracts, Stripe account, customer base, wallet liability, December receivables), effective 1 Jan 2027, delivery 1 Feb 2027. Jan and the BV sign.
- Jan: Cloudflare billing (three accounts), domain registrants, Google Cloud billing account, Resend, Anthropic, OpenAI; the BV's bank account ready for Stripe payouts.
- Claude: code PR merged, inert until the switch date; store texts updated; the list of founders' legal pages to fix.

**31 January → 1 February (switch)**
- Jan: W's Stripe balance paid out; Stripe updates (section 3) as Stripe Support set them up.
- Claude: set `ENTITY_FROM`; check `/terms`, `/privacy`, a test invoice, a Checkout page and an ads card; `scripts/check-dashboard.mjs` green.

**After**
- Jan / adviser: W's last VAT return (by 30 April 2027); deregister W, or keep it for its other activity; W's income tax return with the stakingswinst; the BV's first corporate tax year.

## Code changes (Claude)

- **One entity module** (`src/platform/entity.ts`): legal name, form, KvK, VAT, address, contact, for W and for the BV, chosen by `ENTITY_FROM` (an ISO date var like `FEE_FLAT_FROM`; empty = W). Used by `/terms`, `/privacy`, the ads seller details and `ADS_PAYOR` (`src/capabilities/ads/ads-const.ts`), and the store texts.
- **`public/terms.html`:** §1 and §18 to the entity; the transfer clause; the ads section loses "the rest of these terms is with W". **`public/privacy.html`:** §1 and §11 controller.
- **`scripts/check-dashboard.mjs`:** its "run by W, KvK 64843769" check follows the entity.
- **`skills/launch/legal.md`:** the host line names the BV.
- **Dashboard:** the one-line move notice with OK, its date stored per user (additive migration).
- **Env:** nothing under path A (`STRIPE_*` keys and `ADS_STRIPE_*` stay). Path B only: new `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_COMPANY`, `STRIPE_CONNECT_LIVE_KEY`, and a re-onboarding flow for connected accounts.
- **Invoices:** none in code: Stripe renders the seller from the account settings (new prefix, section 3). The ads invoices already use the BV's constants.

## Questions for the adviser

1. Route A or B, given W's other activity and the value; the valuation memo.
2. The economic date of 1 January 2027 with civil delivery on 1 February: fine with a voorovereenkomst signed in December?
3. Does Beleidsbesluit 2026 (retroactive ruisende inbreng) cover a sale to an existing BV, if the signing slips?
4. Do W's EU consumer sales count toward the BV's €10,000 OSS threshold after the transfer?
5. A separate operating BV under the BV: worth it?
6. Price on a loan account: interest and repayment terms that hold up.

## Sources

- Art. 3.65 Wet IB 2001: https://wetten.overheid.nl/jci1.3:c:BWBR0011353&artikel=3.65
- Besluit geruisloze omzetting (standard conditions, existing BV, 3-year lock, 15 months): https://zoek.officielebekendmakingen.nl/stcrt-2025-37092.html
- Beleidsbesluit terugwerkende kracht bij ruisende inbreng 2026: https://zoek.officielebekendmakingen.nl/stcrt-2026-36812.html
- Belastingdienst, change of legal form: https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/ondernemen/onderneming_wijzigen_of_beeindigen/uw_onderneming_wijzigt_van_rechtsvorm/
- Belastingdienst, VAT on a business transfer: https://www.belastingdienst.nl/wps/wcm/connect/nl/btw/content/btw-onderneming-wijzigen-of-beeindigen
- Geleideformulier voorovereenkomst of intentieverklaring: https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/themaoverstijgend/programmas_en_formulieren/geleideformulier_voorovereenkomst_of_intentieverklaring
- Stakingsaftrek 2026 (€3,630): https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/winst/inkomstenbelasting/veranderingen-inkomstenbelasting-2026/ondernemersaftrek-2026/stakingsaftrek-2026 ; MKB-winstvrijstelling 12.7%: https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/winst/inkomstenbelasting/inkomstenbelasting_voor_ondernemers/mkb_winstvrijstelling
- Ondernemersplein, three routes: https://ondernemersplein.overheid.nl/bedrijfsvoering/rechtsvormen-en-organisatie/uw-eenmanszaak-omzetten-naar-een-bv
- Art. 37d Wet OB: https://wetten.overheid.nl/BWBR0002629/2026-01-01 ; art. 6:155, 6:159, 6:236 BW: https://wetten.overheid.nl/BWBR0005289/2026-07-16
- Stripe: account to a different entity https://support.stripe.com/questions/transfer-a-stripe-account-to-a-different-entity-due-to-a-business-sale-or-acquisition ; account owner https://support.stripe.com/questions/change-the-owner-of-a-stripe-account ; copy data https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve ; subscriptions https://docs.stripe.com/billing/subscriptions/import-subscriptions-toolkit ; connected accounts https://docs.stripe.com/connect/configuration-migration-guide
- Cloudflare: registrant changes https://developers.cloudflare.com/registrar/account-options/domain-contact-updates ; billing https://developers.cloudflare.com/billing/update-billing-info/
- Google Cloud billing account type: https://docs.cloud.google.com/billing/docs/how-to/modify-billing-account
