# Pricing change: what founders are told

**Superseded by pricing v3** (Jan, 8 Dec 2026: [pricing-v3.md](pricing-v3.md)). The draft that stood here (7 Dec: the Company plan at $20 a month with 2 companies, $10 of usage included, from #221) was never sent and is dropped. The text founders get is part 1 of the combined notice in [notice-mailer.md](notice-mailer.md); nothing is sent from this file.

## What the notice says (v3)

- Companies are free, as many as you like. No plan, no trial.
- Usage (hosting, AI, email from apps, calls) is paid from the usage wallet at our cost + 10%, above a free $2 a month per account (`FREE_ALLOWANCE_USD`), shared by all its companies.
- Paid things (apps with code, a phone number, ads, domains, email above 20 a day) need a saved card with auto-recharge, once. The website and its sign-up form stay free without one.
- With that card the founder's AI can buy a domain or a phone number without a checkout link: up to $50 a purchase and $100 a month; raising a limit is the founder's own click; a receipt for every purchase.
- Builder share: 50% of our revenue from a company the founder built and handed over, for 12 months, to their wallet.
- The fee on sales: a flat 10% of each payment, at least €0.30, Stripe's fees included, for payments from [fee date]; no month costs more than the old brackets up to the end of [cap month]. Unchanged from #221.
- Existing subscribers (Jan approved 8 Dec): the subscription is cancelled at the end of the period that runs on the switch day, nothing more is charged, and the wallet gets 2 months of their fee (`{{credit_usd}}`).
- Prices without VAT.

## Dates to fill in

- [fee date]: `FEE_FLAT_FROM`, the minute Stripe's platform pricing changed (on or after the notice's day).
- [cap month]: the calendar month that holds [fee date] + 30 days. /terms shows the same month by itself.
- The switch: `PRICING_V3_BILLING_FROM` = the notice's effective date (1 February 2027). The usage markup starts with it (the first full month); `USAGE_MARKUP_FROM` can stay empty.

Selling more than $10,000 a month: the pricing page and terms say "talk to us for a lower rate".
