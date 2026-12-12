# Moving the business from W to the BV

Plan of 8 December 2026, changed on 12 December 2026 (Jan: the business in the BV this weekend). **W** is the sole proprietorship (KvK 64843769), **the BV** the owner's BV (founded 9 Nov 2026). **unverified** marks what no primary source confirmed. No figures of the business here: this repo is public.

## Short answer

1. **The sale is signed on the weekend of 12 December 2026.** From that day the brands, domains, code rights, the Stripe account and the business's result are the BV's. Nothing retroactive.
2. **Accounts made on or after 14 December 2026** (`BV_FROM`) are with the BV from the start.
3. **Older accounts and their data move on 15 January 2027** (`BV_ALL_FROM`), after 30 days' notice (terms §16). The email goes out by 15 December; Monday 14 December is the plan.
4. **Prices don't move:** 1 February 2027, as before (`PRICING_V3_BILLING_FROM`, terms version `2027-02-01`). Only the flat 10% on sales starts earlier: 12 December 2026, 11:00 UTC (`FEE_FLAT_FROM`).
5. **One text for both groups.** The pages name both dates and both parties, so nobody needs a page of their own and nothing has to switch on 15 January.

## What signing now breaks, and the smallest fix

| Problem | Fix |
|---|---|
| Stripe has one account, in the BV's name: every invoice now names the BV, also for customers whose contract is with W until 15 January | Collection on the customers' Company subscriptions is paused until 15 January 01:00 Dutch time (done 12 Dec 2026, "void invoices"; [Stripe](https://docs.stripe.com/billing/subscriptions/pause-payment): they stay active, invoices are voided, no emails). What anyone buys from `BV_FROM` (credit, domains, ads) is sold by the BV: the terms say so. Then W has nothing to invoice |
| W's invoice numbers are in the same account | Invoice numbering across the account with a new prefix: the BV's own series |
| `/dpa` promises 30 days' email before a sub-processor is added. The BV working on W's users' data would be one | The other way round: W keeps the provider accounts that hold users' data until 15 January and runs the systems. For the BV's new accounts W is the sub-processor, named in the terms they accept (`/dpa`, `/security`). The sale contract holds the processor clause (GDPR art. 28) |
| The accounts at Stripe, Twilio and the ad networks, with data of W's users, are already the BV's | Can't be undone. Until 15 January the BV is W's processor there: a clause in the sale contract, a row on `/security`, a line in the notice. The DPA's 30 days' notice for a new sub-processor was missed for these three; the row repairs that only from now on |
| The live terms have no transfer clause | The law allows it (section 2), with the notice and the right to leave |
| Accounts made in January can't get 30 days' notice of 1 February | The terms they accept name version `2027-02-01` and its date (§16) |

**Without a split?** Two ways, both weaker:
- *Everything moves on 15 January, also new sign-ups.* One party at a time, but the business isn't the BV's this weekend and Stripe's invoices are wrong for everyone until then.
- *Everybody moves at once.* Breaks the promised 30 days.

So: the split, in the text and not in the code. It costs one function and a paragraph per page. If the send slips past 15 December, `BV_ALL_FROM` becomes 1 February 2027. If only part of it went out by then (the mailer pauses itself at hard bounces), the contract moves whoever got the email later on 1 February, or 30 days after it if that is later; the code has one date, so that group needs its own text and date first.

## Status (12 December 2026)

| Part | State |
|---|---|
| `/terms`, `/privacy`, `/dpa`, `/security` with both parties | Ready, off: `BV_FROM` is empty |
| Terms version `2027-02-01` | Names 15 January; publish again before the send |
| Ads seller, ads invoices | The BV since the start |
| The notice | New text, not stored, not sent ([notice-mailer.md](notice-mailer.md)) |
| Stripe platform account | In the BV's name; its new terms wait for Jan |
| `launch` skill's host line | 15 January |
| Founders' own legal pages that name W as host | After 15 January (Claude lists them, a card per founder) |

## 1. Tax

**Nothing retroactive.** The result counts for the BV from the day of signing. W's result up to that day stays in W, with the gain on the sale.

| Route | What happens | Fits us? |
|---|---|---|
| **A. Sale (activa-passiva)** | W sells the platform (brands, domains, code rights, contracts, Stripe account, customer base, wallet liabilities) to the BV at market value. W pays income tax on the gain (*stakingswinst*), less the stakingsaftrek (at most €3,630 in a lifetime, only when W stops entirely; no hours test in art. 3.79) and then the 12.7% MKB-winstvrijstelling. The BV books the price as its cost. No notary, no approval. | **Yes.** Works with an existing BV. |
| **B. Geruisloze omzetting (art. 3.65 Wet IB)** | No tax now; the BV takes over the book values. A request to the inspector, the **whole** enterprise against shares, a notary deed, no sale of shares within 3 years. | No: more paperwork than the tax it saves. |
| **C. Move without a price** | The business passes to the BV anyway. The Belastingdienst then sets a value itself, with no document on our side. | **No.** Route A done badly. |

- **The price:** market value, supported by one page (revenue, costs, paying customers, what a stranger would pay) kept with the books of both. Too low moves profit to the BV untaxed; too high is a disguised dividend. Paid by bank transfer soon after the date: a price left as a loan becomes a claim on the own BV, taxed in box 1 (art. 3.92 Wet IB).
- **The contract** is in writing, because the BV deals with its own sole shareholder (art. 2:247 BW) and because copyright only moves by a deed that names the rights (art. 2(3) Auteurswet). One person signs for both sides. With a conflict of interest and no supervisory board the general meeting decides (art. 2:239(6) BW), so the shareholder's resolution is part of the same paper. Check the BV's articles.
- **The BV's side:** corporate tax on the platform from the day of signing. The director-shareholder's customary wage (art. 12a Wet LB) applies to work for the BV: the norm, or what is usual for the work if that is less; not if that comes to at most €5,000 a year.

**VAT**
- The whole platform passes under one contract and the BV carries it on: not a supply (art. 37d Wet OB; the Belastingdienst names a sole proprietorship becoming a BV as an example). That a part (user contracts, provider accounts) follows a month later under the same contract doesn't change that in our reading: **unverified**.
- The BV invoices under **its own VAT number** from the day of signing. W invoices customers nothing after it (collection paused).
- Until 15 January W still pays the providers. It passes that on to the BV on one invoice, at cost, with 21% VAT, which the BV deducts.
- What the BV paid for the platform before the signing (Twilio, ad accounts): one invoice to W, with VAT.
- The BV: Stripe Tax registration NL. Until it is on, 21% is inside the price of what Dutch customers and EU consumers pay. EU consumers: Dutch VAT until the BV's cross-border B2C sales pass €10,000 a year, then OSS (register before crossing it).

**KvK**
- The BV: add the platform activity and the trade names **OpenPolsia** and **Firmkit** (online, Jan), **within a week of the signing** (art. 20(2) Handelsregisterwet): by 20 December when signed on the 13th.

**Closing W, after 15 January**
1. No contract, domain or provider account left in W's name; the invoice to the BV sent and paid; the price received.
2. Deregister W at the KvK (online, DigiD, free, final), with the day it really stopped: the date may lie up to a year back or 60 days ahead.
3. The KvK tells the Belastingdienst, which writes within about 8 weeks about the last VAT return. Until then, file every return that is listed (Q4 2026 by 31 January, Q1 2027 by 30 April 2027).
4. The gain falls in W's income tax return over 2026, when the brands, domains and code passed; W ends in 2027. In which year the stakingsaftrek counts then: **unverified**.
5. Keep W's books 7 years. Close its bank account last.

## 2. Customers

- **Law.** Moving a contract needs the customer's cooperation (art. 6:159 BW); moving a debt, such as wallet credit, the creditor's consent (6:155). Advance consent in general terms is black-listed against consumers (6:236(e)), **except** "if the transfer is in connection with the transfer of an enterprise" or the customer can end the contract at any time. Both are true here. Today's terms have no transfer clause, so for older accounts the move rests on the notice, the right to leave with a refund, and going on using the service.
- **Privacy.** On 15 January the BV becomes controller (and processor for founders' apps). The notice says so; the legal basis for moving the data is the contract and our legitimate interest in transferring the business (GDPR art. 6(1)(b), (f)).
- **One email** to every account holder, from the brand they signed up on: the move and the pricing change in one text. Accounts made under the BV get it without the line on the move.
- **Explicit OK:** the dashboard's line with an OK button, stored with a date. Not required.
- **Wallet balances** move as they stand; the BV takes over the liability and W hands over the matching money.

## 3. Stripe

The platform account stays, with its Connect platform, Express accounts, subscriptions, cards, webhooks and keys. It already names the BV. Left to do: accept its new terms, the BV's bank account, public business details and VAT number, default invoice footer, a new invoice prefix with numbering across the account ([Stripe](https://docs.stripe.com/invoicing/customize)), Stripe Tax. First pay W's balance out to W's bank. The ads account stays separate.

## 4. Accounts and vendors

| Account | When | What changes |
|---|---|---|
| Stripe platform | This weekend | Section 3 |
| Domains firmkit.ai, .cc, .cloud, .dev, openpolsia.com, .app | The right passes on signing; the registrant can follow | Registrant organization → the BV: a Change of Registrant with an approval email; tick **"Do not apply 60 day transfer lock"** ([docs](https://developers.cloudflare.com/registrar/account-options/domain-contact-updates)) |
| Cloudflare (main, "Firmkit AI", Realtime) | 15 January | Billing only: company name, address, VAT number, card ([docs](https://developers.cloudflare.com/billing/update-billing-info/)). Assignment terms of the self-serve agreement: **unverified** |
| Resend | 15 January | Billing details and VAT number (**unverified** whether self-serve) |
| Google Cloud (OAuth clients) | 15 January | A payments profile can't change type ([docs](https://docs.cloud.google.com/billing/docs/how-to/modify-billing-account)): a new billing account on a profile of the BV; link the projects |
| Anthropic, OpenAI | 15 January | Billing name and VAT number |
| Twilio, ad networks, Stripe ads account | | Already the BV |
| Store and directory listings | After 15 January | Company name ([submissions.md](submissions.md) §5) |
| GitHub, social developer apps, email addresses | | Stay |

## 5. Step plan

**Before the signing**
- The independent legal and money review of [#471](https://github.com/janwilmake/openpolsia/pull/471).

**The weekend (by Sunday 13 December)**
1. Jan: sign the contract and the price note; the BV pays the price.
2. Jan: Stripe's terms, bank account, details, prefix. Collection is paused already (12 Dec). The invoices that were open on the overdue subscriptions are not voided by that: Jan decides what happens to them.
3. Claude, after Jan's go: merge, set `BV_FROM` to `2026-12-14T00:00:00Z`, deploy before that minute, publish version `2026-12-14` (what new sign-ups accept) and `2027-02-01` again, store the notice. Later than that: the next midnight UTC, and the same date in the `launch` skill.

**Monday 14 December, at the latest the 15th**
- Claude: dry run. Jan: "send".

**By 20 December** (a week after the signing)
- Jan: KvK activity and trade names.

**By 28 December**
- Jan: the BV in the register of the Cyberbeveiligingswet (below); domain registrants.

**15 January**
- Jan: billing details at the providers; the processor work of W ends. Subscriptions collect again, now for the BV.
- Claude: check the pages, a test invoice and a Checkout page.

**After**
- Jan: the letters to authorities in the BV's name; close W (section 1).

**The register of the Cyberbeveiligingswet** (domain resellers). The duty (art. 44, 47) lies with whoever sells the domains. A first registration is due within a month (art. 47(4)); two weeks is only for changes. The BV sells from 14 December: by 14 January. W sold from 8 December until then: by 8 January for those days. 28 December is early enough for both. [Mijn NCSC](https://www.ncsc.nl/cyberbeveiligingswet-nis2/registreren), eHerkenning on the BV's KvK number with a mandate: EH2+ says the NCSC, level 3 says the [RDI](https://www.rdi.nl/onderwerpen/digitale-weerbaarheid/cyberbeveiligingswet/registratieplicht).

## Code

- `src/platform/entity.ts`: both parties' legal details; `BV_FROM` (a var in wrangler.json, empty: W runs everything); `BV_ALL_FROM` (a constant); `partyOf(env, createdAt, now)`: who an account is with. Counted on `GET /admin/api/terms` (`accounts`).
- The pages: `<!--if:w-->` and `<!--if:bv-->` blocks and the dates as markers (`price-pages.ts`). From 1 February version `2027-02-01` takes over by itself.
- `notices.ts`: the flag `moves`; the send refuses the line on the move while `BV_FROM` is unset or still ahead, or with fewer than 30 days left. Both dates are in the hash a send confirms. Until 15 January a text that names the BV outside that block, or a block without the code's date, is refused.
- Stripe writes the seller on invoices from the account's settings.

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
- Stripe: account to a different entity https://support.stripe.com/questions/transfer-a-stripe-account-to-a-different-entity-due-to-a-business-sale-or-acquisition ; pause collection https://docs.stripe.com/billing/subscriptions/pause-payment ; invoice numbering https://docs.stripe.com/invoicing/customize ; account owner https://support.stripe.com/questions/change-the-owner-of-a-stripe-account ; copy data https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve ; subscriptions https://docs.stripe.com/billing/subscriptions/import-subscriptions-toolkit ; connected accounts https://docs.stripe.com/connect/configuration-migration-guide
- Cloudflare: registrant changes https://developers.cloudflare.com/registrar/account-options/domain-contact-updates ; billing https://developers.cloudflare.com/billing/update-billing-info/
- Google Cloud billing account type: https://docs.cloud.google.com/billing/docs/how-to/modify-billing-account
