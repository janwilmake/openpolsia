# Pricing change: email to paying founders (draft, not sent)

Draft of 7 Dec 2026 for the change of 6 and 7 Dec 2026 (PR #221). Jan approves the text before it goes out. Plain text, one email per founder, from the brand they signed up on (replace [Brand]: Firmkit or OpenPolsia; [site]: firmkit.cc or openpolsia.com).

Fill in before sending, from the real dates (nothing below is fixed):
- [move date]: when their subscription moves to the new price (the admin route `POST /admin/api/billing/plan-move`, run after this email).
- [fee date]: when the flat fee starts: `FEE_FLAT_FROM`, the minute Stripe's rule changed (nothing starts it but that var). Send this email first; the fee date is the same day or later.
- [usage month]: the first day of the month after [move date] (the old $50 included usage runs to the end of the month of the move).
- [usage month] is also when the 10% usage markup starts (decided 7 Dec: every resold service carries 10%, like the Stripe share; existing usage only after this notice): the var `USAGE_MARKUP_FROM` (ISO UTC, the first of that month; a time inside a month starts it with the next month).
- [cap month]: the calendar month that holds [fee date] + 30 days (e.g. a fee date of 15 December gives January 2027). /terms shows the same month by itself.

Two versions of the plan paragraph: A for a founder with 1 company, B for one with 2 or more.

---

Subject: [Brand]: a lower price, and a second company on your plan

Hi [first name],

We're making [Brand] cheaper and simpler. What changes for you:

A (1 company):
- Your plan now covers 2 companies for $40 a month (was 1 for $50). The second slot is yours to use: start or activate another company whenever you like. This starts with your first invoice after [move date]; nothing to do, and nothing is charged in between.

B (2 or more companies):
- Your plan stays at [n] companies, now $20 a month each instead of $50: $[20 × n] a month instead of $[50 × n], from your first invoice after [move date]. Nothing to do.

For everyone:
- Our fee on your sales becomes a flat 10% of each payment, at least €0.30 (never more than the payment), with Stripe's own fees included. It was 20% of the first €100 a month and less above. It applies to payments from [fee date]; payments before keep the old fee, with its refund early the next month as before. Refunds and lost disputes still get their share of the fee back.
- For 30 days, nobody pays more: up to the end of [cap month], no month costs you more than the old brackets would have. If you sell more than about €1,400 in a month, the difference comes back early the month after.
- Each company includes $10 of app usage a month (was $50), from [usage month]. Above it your usage wallet pays, up to the cap you set. Most companies use far less than $10.
- Usage above that (hosting, AI, email and other services we run for your apps) is billed at our cost plus 10%, from [usage month]. It was at cost. Services we resell, like phone numbers, video calls and ads, are cost plus 10% from the start, the same as our share on your sales.
- Prices are shown without VAT. [Only once Stripe Tax is on: Where VAT applies, Stripe adds it to new checkouts and invoices. Buying as an EU business? Add your VAT number in the billing portal and you pay none (reverse charge).]

Selling more than $10,000 a month? Reply to this email and we'll agree a lower rate.

The details: https://[site]/pricing and https://[site]/terms.

Jan
[Brand]
