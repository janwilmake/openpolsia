# Company credits and balances

Research of 1 December 2026, from official documentation and regulator pages (sources below). Not legal or tax advice: the open questions at the end go to counsel and a tax advisor before we build. Roadmap item: "Company credits" (11) in [ROADMAP.md](../ROADMAP.md#connections-to-the-real-world).

## The question

Can every company have a balance that the founder adds money to, or that fills from its revenue, from which the company's AI pays for things: ads, domains, phone numbers, print-on-demand, software, freelancers, our own infrastructure? With budgets, approval cards above an amount, and a ledger.

## Short answer

1. **Now, legal and small:** prepaid OpenPolsia credits. The founder tops up; OpenPolsia sells every item bought with credits in its own name and pays suppliers with its own Stripe Issuing cards.
2. **Blocked for now:** spending the company's own Stripe revenue directly, and cards or accounts per company. Our Connect setup (Express accounts, Stripe carries the losses) rules out debits and, for now, Issuing on those accounts.
3. **Later:** real accounts per company through a banking partner (Stripe Treasury, Swan, Airwallex, Wise Platform).

## 1. Prepaid credits for OpenPolsia's own services

**Payments law**
- E-money must be "accepted by a natural or legal person other than the issuer" (EMD2 art. 2(2)). Credits that only OpenPolsia accepts, for its own supplies, are not e-money. Strictly they don't even need the limited-network exclusion; if we ever rely on it, DNB must be notified once yearly volume reaches €1m ([DNB](https://www.dnb.nl/en/sector-information/supervision-sectors/payment-institutions/licensing-requirement-for-payment-service-providers-overview/payment-services-not-requiring-authorisation)).
- What keeps it that way:
  - OpenPolsia buys domains, ads, software and freelancers in its own name and resells them; it is never a pass-through payer.
  - Credits can't be moved between companies.
  - No cash-out on demand; unused credits are refunded only when the account closes; credits expire.
- To check with Dutch counsel: that top-ups are advance payment for services and not "opvorderbare gelden" (repayable funds, art. 3:5 Wft). This point is from general knowledge, not a checked source.
- Coming EU rules (PSR/PSD3, texts agreed 23 April 2026, applying about 21 months after publication) tighten the limited-network exclusion and drop the commercial-agent exclusion for platforms acting for both buyer and seller ([Freshfields](https://www.freshfields.com/en/our-thinking/blogs/risk-and-compliance/psd3-psr-what-the-eus-new-payments-rules-mean-for-your-business-102mrom)). One more reason to stay the seller, not an intermediary.

**VAT**
- Credits spendable on supplies with different VAT treatments are a multi-purpose voucher, or simply a payment on account. Either way: no VAT at top-up; VAT is due when credits are spent, on each supply OpenPolsia makes ([Belastingdienst](https://www.belastingdienst.nl/wps/wcm/connect/bldcontentnl/belastingdienst/zakelijk/btw/bijzondere_regelingen/vouchers-zegels-waardebonnen); Directive [2016/1065](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016L1065)).
- For business customers the place of supply is the customer's country: reverse charge for EU businesses, out of scope for non-EU businesses, 21% for Dutch ones.
- Reselling in our own name counts as making the supply ourselves (art. 28), so VAT applies to the full amount.
- Keep print-on-demand goods out of credits: reselling physical goods makes OpenPolsia a goods seller (OSS/IOSS, imports).

**Accounting**: a top-up is a contract liability (deferred revenue), revenue when spent; expired credits are recognised as breakage; gross revenue where OpenPolsia is the principal.

**Refunds and expiry** (business customers, set by contract): credits valid 12 to 24 months, refunded on closing, no other cash-out.

**Building it with Stripe**
- A Checkout Session in payment mode for top-ups; the ledger in our own database.
- Stripe Billing credit grants only apply to metered subscription invoices, and Stripe prohibits using them as stored value or for payments to third parties ([docs](https://docs.stripe.com/billing/subscriptions/usage-based/billing-credits)). Use them only for our own metered infrastructure, if at all.
- Effort: small to medium.

## 2. Spending the company's own Stripe revenue

| Route | Verdict |
|---|---|
| Account debits | Not possible: only where the platform is liable for negative balances ([docs](https://docs.stripe.com/connect/account-debits)). Stripe's alternative is billing the account through a subscription. |
| Pay with Stripe balance | Preview, Accounts v2 only, "only… subscription payments"; only revenue from payments counts; NL supported ([docs](https://docs.stripe.com/payments/pay-with-balance)). Can pay the $20/month subscription; whether it can pay metered usage invoices for resold services is a question for Stripe. |
| Redirecting payouts | Not available: payouts go to the account holder's own bank account (general knowledge, no doc page found). |
| Issuing cards on connected accounts | Only for accounts "where your platform is responsible for requirements collection and loss liability" (Custom); other accounts are "a new feature. Contact Stripe support" ([docs](https://docs.stripe.com/issuing/connect)). Local issuing: EEA account holders only, NL listed ([docs](https://docs.stripe.com/issuing/global)). Revenue can fund the card balance through the Balance Transfer API (private beta, 1 business day in the euro area, [docs](https://docs.stripe.com/issuing/connect/funding)). About €0.10 per virtual card; cross-border 1% + €0.30, plus 2% for currency conversion (verify). |
| Issuing for agents | Private preview since September 2026: single-use cards, merchant-category and per-transaction limits, real-time approve/decline webhooks with a 2-second timeout ([docs](https://docs.stripe.com/issuing/agents)). Two tracks: cards for your own business (apply in the Dashboard) and cards for your platform (contact sales). |

## 3. Real accounts per company (banking-as-a-service)

| Provider | Offers | Licence holder | Account holders | Cost | Effort |
|---|---|---|---|---|---|
| Stripe Treasury for platforms | Financial accounts, payments to third parties, cards | Stripe | EU private preview incl. NL; Custom accounts ([docs](https://docs.stripe.com/treasury/connect)) | Quote | M–L |
| Swan | IBAN per account, cards, SEPA | Swan (French EMI) | EEA | From €2,990/month ([pricing](https://www.swan.io/pricing)) | L |
| Treezor | Accounts, cards with merchant-category limits | Treezor (Société Générale) | EEA | Quote | L |
| Adyen for Platforms | Business accounts, transfers, cards | Adyen (Dutch bank) | Eurozone, UK, US; in development ([docs](https://docs.adyen.com/business-accounts)) | Enterprise | L, needs Adyen as acquirer |
| Mangopay | Wallet per user with virtual IBAN, payouts | Luxembourg and UK EMI | EEA/UK businesses | Quote | L |
| Airwallex | Accounts in 20+ currencies, payouts to 200+ countries, cards | Airwallex | Global | Quote ([page](https://www.airwallex.com/us/embedded-finance/payments-for-platforms)) | L |
| Wise Platform | Embedded multi-currency accounts ([docs](https://docs.wise.com/api-docs/guides/embedded-finance)) | Wise | Broad | Quote | L |

Only Airwallex and Wise realistically cover founders outside the EEA.

## 4. Paying third parties

- Virtual cards need a licensed issuer (Stripe, Swan, Airwallex). Our own card for our own purchase needs only Stripe's approval, no licence of our own.
- OpenPolsia paying its own subcontractors (for example freelancers it hires) needs no licence. Paying from a company's money on its behalf is money remittance: that needs a partner's licence (Treasury, Swan, Airwallex, Wise).

## 5. Payment products for AI agents

| Product | Status | EU | Fit |
|---|---|---|---|
| Stripe Issuing for agents, Shared Payment Tokens, Link agent wallet | Private / public / public preview | Issuing works in NL | Best fit |
| Stripe MPP / x402 (stablecoins) | MPP private preview | Stablecoin payments: US businesses only | Later |
| Mastercard Agent Pay | All European issuers enabled at network level, June 2026 ([Mastercard](https://newsroom.mastercard.com/news/europe/en/perspectives/en/2026/europe-is-building-the-foundations-for-trusted-agentic-commerce/)) | Yes | Through the issuer |
| Visa Intelligent Commerce | Live pilots, 30+ EU issuers ([Visa](https://developer.visa.com/capabilities/visa-intelligent-commerce/overview)) | Yes | Through the issuer |
| Payman, Skyfire, Crossmint | Startups | Unconfirmed | Not as the core |

## 6. When we'd need a licence

- No licence: OpenPolsia as seller of its own credits, or using a partner's licence (Swan, Stripe).
- Licence needed (EMI or payment institution from DNB): holding money founders can spend at third parties, or paying out on companies' behalf, without a partner. That brings safeguarding, KYC/AML (Wwft) and capital requirements.
- Either way: EU sanctions screening applies to OpenPolsia, which matters with founders worldwide.

## Phased plan

| Phase | What | Effort |
|---|---|---|
| 1 | Ledger, budgets, approval cards; top-ups through Checkout; credits for our infrastructure, domains, phone numbers, freelancers (contracted by OpenPolsia) and ads (our agency accounts); suppliers paid with OpenPolsia's own Stripe Issuing cards (one per company or task, with limits, approved through the real-time webhook); terms: no transfers, no cash-out, refund on closing, expiry | S–M |
| 2 | Revenue feeds the balance (usage invoices paid from the Stripe balance if Stripe allows, or an opt-in sweep); cards per company (EEA) through Issuing on connected accounts plus Balance Transfers, or Treasury for platforms | M–L |
| 3 | Real accounts for founders worldwide through Airwallex or Wise Platform, with Swan for the EU | L |

## Built: the usage wallet (December 2026)

The first use of credits, for our own infrastructure only: what a paid company's apps use above the $10 a month the plan includes (was $50 until 6 Dec 2026) (Cloudflare's list prices, 1:1). One wallet per user account; top-ups by Stripe Checkout ($10 to $1,000, an invoice; VAT at top-up since 6 Dec 2026 behind STRIPE_TAX, see wallet-stripe.ts), auto-recharge off by default; a monthly cap per company; an append-only ledger in D1; expiry after 24 months; refund on closing by an admin adjustment. Code: `src/wallet.ts`, `src/wallet-stripe.ts`, `src/wallet-tools.ts`; terms: section 10 of /terms.

## Open questions

1. Stripe: Issuing for agents (own-business track) for a Dutch company; Issuing and Balance Transfers on Express accounts with Stripe carrying losses, in the EEA; Treasury for platforms in the EU with Managed Risk; whether Pay with Stripe balance can collect metered usage invoices; whether credits for our own services are acceptable to them.
2. Dutch fintech counsel: credits not e-money or repayable funds; the reseller model; PSR timing.
3. Tax advisor: multi-purpose voucher or payment on account; gross revenue as principal; print-on-demand goods.
4. Google Ads and Meta: reseller and agency billing terms.
5. Our decision: keeping "Stripe carries the losses" blocks debits and (for now) Issuing on connected accounts. Custom accounts would unblock both, but then KYC and fraud losses are ours.

Not confirmed: banking-as-a-service prices other than Swan's, Stripe's EU Issuing transaction fees, the exact text of the Wft repayable-funds exemption.
