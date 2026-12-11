# Moving the business from W to the BV

Plan of 8 December 2026, changed on 11 December 2026. Decisions (Jan): everything that W runs today (OpenPolsia and Firmkit: terms, subscriptions, usage wallet, platform fee, Stripe, accounts) moves to the BV on **one date, 1 February 2027**; the move comes first, letters to authorities go out after it in the BV's name; no adviser; W closes after the move. **W** is the sole proprietorship (KvK 64843769), **the BV** the owner's BV (100% owned, founded 9 Nov 2026). **unverified** marks what no primary source confirmed. No figures of the business here: this repo is public.

## Short answer

1. **One date: 1 February 2027**, for tax, VAT, contracts, Stripe and the terms. Signed on or before that day, the sale needs no pre-agreement, no form to the Belastingdienst and no notary. January's result stays in W.
2. **Tax route: W sells the platform to the BV** at its market value, with a one-page note that supports the price. W pays income tax on the gain, less the stakingsaftrek.
3. **VAT:** none on the transfer (art. 37d Wet OB). The BV invoices under its own VAT number from 1 February; W files its last return.
4. **Customers:** one email by **22 December** that combines the pricing change, the ads terms and the move (30 days' notice, terms §16). Objectors get unused wallet credit back. Balances move as they stand.
5. **Stripe: keep the same account and change its legal entity** to the BV through Stripe Support. That keeps the Connect platform, every Express account, subscriptions, saved cards, webhooks and keys. A new account is the fallback only: it would force every founder to re-onboard Connect.
6. **Other accounts:** almost all of it is billing details (Cloudflare, Resend, Anthropic, OpenAI) plus the domain registrant. Google Cloud needs a new billing account (a payments profile can't change type). Twilio and the ad networks are already the BV.
7. **Not earlier.** The 30 days' notice and the pricing switch (counted per calendar month) make 1 February the first possible month start. Stripe's answer can only make it later.

## Status (11 December 2026)

| Part | State |
|---|---|
| Terms and privacy page naming the BV, with the transfer clause (§18) | Done: version `2027-02-01`, switches by itself on the date |
| `/dpa` | Done: `src/platform/entity.ts`, switches the same minute |
| `/security` | Names no party; nothing to switch |
| Ads seller, ads skill, ads invoices | Done: the BV since the start |
| `launch` skill's host line | Done in [#465](https://github.com/janwilmake/openpolsia/pull/465) |
| Store texts | [submissions.md](submissions.md) has the BV from the date; the forms themselves after 1 Feb (Jan) |
| Dashboard's "New terms … OK" line | Done: shows after the notice |
| The notice | Text ready, not sent ([notice-mailer.md](notice-mailer.md)) |
| Founders' own legal pages that name W as host | To do after 1 Feb (Claude lists them, a card per founder) |
| Stripe's answer | Not asked yet |

## 1. Tax

**Why one date.** The plan of 8 December had an economic date (1 January) before the civil one (1 February). Under [the 2026 decree](https://zoek.officielebekendmakingen.nl/stcrt-2026-36812.html) the result can't count for the BV from before the day a (pre-)agreement is signed, unless you ask for retroactive effect under its conditions. With one date there is nothing retroactive, so neither the December pre-agreement nor the request is needed. The price of that: January's result is taxed in W (income tax) and not in the BV (corporate tax), and W's income tax return for 2027 covers January and the gain. For a young business that is little; it saves a contract, a registered letter and a month of split books.

| Route | What happens | Fits us? |
|---|---|---|
| **A. Sale (activa-passiva)** | W sells the platform (brands, domains, code rights, contracts, Stripe account, customer base, wallet liabilities) to the BV at market value. W pays income tax on the gain (*stakingswinst*), less the stakingsaftrek (at most €3,630 in a lifetime, only when W stops entirely; no hours test in art. 3.79) and then the 12.7% MKB-winstvrijstelling. The BV books the price as its cost. No notary, no approval. | **Yes.** Works with an existing BV. |
| **B. Geruisloze omzetting (art. 3.65 Wet IB)** | No tax now; the BV takes over the book values. A request to the inspector, the **whole** enterprise against shares, a notary deed, no sale of shares within 3 years. | No: more paperwork than the tax it saves. |
| **C. Move without a price** | The business passes to the BV anyway. The Belastingdienst then sets a value itself, with no document on our side. | **No.** Route A done badly. |

- **The price:** market value, supported by one page (revenue, costs, paying customers, what a stranger would pay) kept with the books of both. Too low moves profit to the BV untaxed; too high is a disguised dividend. Paid by bank transfer soon after the date: a price left as a loan becomes a claim on the own BV, taxed in box 1 (art. 3.92 Wet IB).
- **The contract** is in writing, because the BV deals with its own sole shareholder (art. 2:247 BW) and because copyright only moves by a deed that names the rights (art. 2(3) Auteurswet). One person signs for both sides. With a conflict of interest and no supervisory board the general meeting decides (art. 2:239(6) BW), so the shareholder's resolution is part of the same paper. Check the BV's articles.
- **The BV's side:** corporate tax on the platform from 1 February. The director-shareholder's customary wage (art. 12a Wet LB) applies to work for the BV: the norm, or what is usual for the work if that is less; not if that comes to at most €5,000 a year.

**VAT**
- The whole platform passes at once and the BV carries it on: not a supply (art. 37d Wet OB; the Belastingdienst names a sole proprietorship becoming a BV as an example). The contract and the settlement say so, and no VAT is written on them.
- From 1 February the BV invoices with **its own VAT number**. W invoices up to 31 January under its own.
- The BV: Stripe Tax registration NL. EU consumers: Dutch VAT until the BV's cross-border B2C sales pass €10,000 a year, then OSS (register before crossing it). Whether W's earlier sales count toward that: **unverified**; ask the Belastingdienst (0800-0543) when it comes near.
- Until 31 January the BV already pays some suppliers for the platform (Twilio, ad accounts). It invoices W for that once, with VAT, or W's customers get no ads before the date.

**KvK**
- The BV, around 1 February: add the platform activity and the trade names **OpenPolsia** and **Firmkit** (online, Jan).

**Closing W, in this order**
1. 1 February: the contracts, Stripe, domains and vendors are the BV's. Not one left in W's name.
2. W's last invoices sent and paid, its last supplier bills paid, the price received.
3. Deregister W at the KvK (online, DigiD, free, final), with the day it really stopped: the date may lie up to a year back or 60 days ahead. So wait until Stripe has confirmed, then file.
4. The KvK tells the Belastingdienst, which writes within about 8 weeks about the last VAT return. Until then, file every return that is listed (per quarter: Q4 2026 by 31 January, Q1 2027 by 30 April 2027).
5. The income tax return over 2027 (filed in spring 2028) has W's result of January and the gain on the sale.
6. Keep W's books 7 years. Close its bank account last.

## 2. Customers

- **Law.** Moving a contract needs the customer's cooperation (art. 6:159 BW); moving a debt, such as wallet credit, the creditor's consent (6:155). Advance consent in general terms is black-listed against consumers (6:236(e)), **except** "if the transfer is in connection with the transfer of an enterprise" or the customer can end the contract at any time. Both are true here, so a transfer clause is valid against consumers too.
- **Terms.** The version of 1 February names the BV and has the transfer clause (§18).
- **Privacy.** The BV becomes controller (and processor for founders' apps). The notice says so; the legal basis for moving the data is the contract and our legitimate interest in transferring the business (GDPR art. 6(1)(b), (f)).
- **One email, by 22 December,** to every account holder (paying or not), from the brand they signed up on: the pricing change, the ads terms and the move in one text ([notice-mailer.md](notice-mailer.md)).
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

- **Ask Stripe now** (Claude drafted it): "Our Dutch sole proprietorship (platform account acct_…) is transferring its business to a Dutch BV with the same owner on 1 February 2027. Can we change this account's legal entity and business type from sole proprietorship to the BV, keeping the account, its Connect platform and its Express connected accounts? What will you need, and does it trigger re-verification or a pause in payouts?" Whether a sole-proprietorship account can switch business type in NL: **unverified** until Stripe answers.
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

**By 18 December**
- Jan: send Stripe the question above (Claude drafted it).
- Claude: the legal and price PRs reviewed, merged and deployed.

**By 22 December**
- Claude: publish the terms version again, dry run; Jan says "send" ([notice-mailer.md](notice-mailer.md)).

**By 22 January**
- Jan: fill in and sign the sale contract and the price note (effective 1 February 2027).
- Jan: Google Cloud billing account of the BV, the BV's bank account ready for Stripe payouts; a date with Stripe for the change.

**31 January → 1 February (switch)**
- Jan: W's Stripe balance paid out; Stripe updates (section 3) as Stripe Support set them up; billing details at Cloudflare, Resend, Anthropic and OpenAI; domain registrants.
- Claude: check `/terms`, `/privacy`, `/dpa`, a test invoice, a Checkout page and an ads card.
- Jan: the BV pays the price; KvK activity and trade names on the BV.

**After**
- Jan: the letters to authorities in the BV's name; close W (section 1).

**The register of the Cyberbeveiligingswet** (domain resellers) doesn't wait for the letters. The duty (art. 44, 47) lies with whoever sells the domains: W until 1 February. The BV can register at [Mijn NCSC](https://www.ncsc.nl/cyberbeveiligingswet-nis2/registreren) as *vrijwillig* before that (NCSC's webinar of June 2026, on that page: voluntary registrations are allowed and can be changed later) and changes it within two weeks after 1 February. eHerkenning on the BV's KvK number with a mandate: EH2+ says the NCSC, level 3 says the [RDI](https://www.rdi.nl/onderwerpen/digitale-weerbaarheid/cyberbeveiligingswet/registratieplicht). Whether that covers W until 1 February: **unverified**, ask the NCSC.

## Code

- `src/platform/entity.ts`: W's and the BV's legal details and `ENTITY_FROM`, a constant equal to the date of terms version `2027-02-01`. `/dpa` and the ads seller read it. `/terms` and `/privacy` switch by version (`terms-versions.ts`). Nothing to set on the day. If the date ever changes, change both, the terms' text and the notice.
- Stripe renders the seller on invoices from the account's settings (new prefix, section 3). The keys stay.
- If Stripe says no (path B): new `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_COMPANY`, `STRIPE_CONNECT_LIVE_KEY`, and a re-onboarding flow for connected accounts.

## Sources

- Art. 3.65 Wet IB 2001: https://wetten.overheid.nl/jci1.3:c:BWBR0011353&artikel=3.65
- Art. 3.79, 3.79a, 3.92 Wet IB; art. 12a Wet LB; art. 2:239(6), 2:247 BW; art. 2 Auteurswet: read in the official XML at https://repository.officiele-overheidspublicaties.nl/bwb/ (BWBR0011353, BWBR0002471, BWBR0003045, BWBR0001886)
- KvK: deregister https://www.kvk.nl/stoppen-en-uitschrijven/eenmanszaak-uitschrijven/ ; the date https://www.kvk.nl/stoppen-en-uitschrijven/zo-kies-je-een-uitschrijfdatum/ ; after it https://www.kvk.nl/stoppen-en-uitschrijven/gestopt-dit-regel-je-na-je-uitschrijving/
- Besluit geruisloze omzetting (standard conditions, existing BV, 3-year lock, 15 months): https://zoek.officielebekendmakingen.nl/stcrt-2025-37092.html
- Beleidsbesluit terugwerkende kracht bij ruisende inbreng 2026: https://zoek.officielebekendmakingen.nl/stcrt-2026-36812.html
- Belastingdienst, change of legal form: https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/ondernemen/onderneming_wijzigen_of_beeindigen/uw_onderneming_wijzigt_van_rechtsvorm/
- Belastingdienst, VAT on a business transfer: https://www.belastingdienst.nl/wps/wcm/connect/nl/btw/content/btw-onderneming-wijzigen-of-beeindigen
- Stakingsaftrek 2026 (€3,630): https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/winst/inkomstenbelasting/veranderingen-inkomstenbelasting-2026/ondernemersaftrek-2026/stakingsaftrek-2026 ; MKB-winstvrijstelling 12.7%: https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/winst/inkomstenbelasting/inkomstenbelasting_voor_ondernemers/mkb_winstvrijstelling
- Ondernemersplein, three routes: https://ondernemersplein.overheid.nl/bedrijfsvoering/rechtsvormen-en-organisatie/uw-eenmanszaak-omzetten-naar-een-bv
- Art. 37d Wet OB: https://wetten.overheid.nl/BWBR0002629/2026-01-01 ; art. 6:155, 6:159, 6:236 BW: https://wetten.overheid.nl/BWBR0005289/2026-07-16
- Stripe: account to a different entity https://support.stripe.com/questions/transfer-a-stripe-account-to-a-different-entity-due-to-a-business-sale-or-acquisition ; account owner https://support.stripe.com/questions/change-the-owner-of-a-stripe-account ; copy data https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve ; subscriptions https://docs.stripe.com/billing/subscriptions/import-subscriptions-toolkit ; connected accounts https://docs.stripe.com/connect/configuration-migration-guide
- Cloudflare: registrant changes https://developers.cloudflare.com/registrar/account-options/domain-contact-updates ; billing https://developers.cloudflare.com/billing/update-billing-info/
- Google Cloud billing account type: https://docs.cloud.google.com/billing/docs/how-to/modify-billing-account
