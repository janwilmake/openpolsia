# Solo companies sell through their owner's Stripe account

Plan, 11 Dec 2026; nothing built. A company where only its owner can act sells through the owner's verified account, with no setup. It gets its own before anyone else joins. Links are Stripe's pages.

## The two checks first

**1. Is the small allowed set safe? Not if we borrow a company's account; yes with one change.** That company's own key is open: its apps, team and books list every payment on the account, so they would see, and could refund, the other companies' customers. **The change: the shared account belongs to the owner, not to a company.** No key lists it. An established company keeps its own account, out of reach. What stays: stolen cards or disputes in one idea can pause payments for all ideas on the shared account. The limit below only keeps that small.

**2. Does Stripe allow it? Not clear, so production stays off until Stripe answers.**
- Stripe's rule: ["You must use separate Stripe accounts for projects, websites, or businesses that operate independently from one another."][multi] No amount, and no definition of "independently".
- Our reading: one person or BV testing several offers, named as the seller everywhere, is one business. An idea with its own team or real revenue isn't. Hence the limit.

Question for Stripe support:

> We run a Connect platform (Express accounts, direct charges). One sole trader or company tests several small products, each with its own name and website. That same legal entity sells, delivers and supports all of them, and is named as the seller on every site. Nobody else takes part, and each product stops at €1,000 in total sales. (1) May these products share that entity's one connected account, or does "operate independently" require an account each from the first sale? (2) If they may, how should we tell you about each website? (3) When must a product get its own account?

If the answer is no: the founder opens a few verified accounts ahead and each idea takes one. No sharing; not tested yet.

## What the founder sees

1. **Once:** "Use this account for all companies only I'm in", on a verified account without sales. One click if there is one; otherwise the usual few minutes, one last time.
2. **A voice idea:** Claude makes the company, the page and one payment link. The founder opens the confirm link, sees "Sold by (your name or BV), not for a client" and the price, and confirms. Live.
3. **The first invite:** "This company first needs its own Stripe account: a few minutes, here." The invite goes out by itself when Stripe is ready. In a hurry: switch live payments off and invite now.

## When it needs its own account

Before: a member or admin joins, a handover, a client's company, another legal entity. Also at €1,000 in total sales (our number; Claude warns at €500), or for anything outside the small set.

**Do we set up all Stripe data a second time?** The founder: only the verification. The rest:

- **Products, prices, links:** we make them again, swap the links on the site, then switch the old ones off.
- **An open checkout:** closed. If it was just paid, it still counts for this company.
- **Old payments:** stay on the owner's account. Refunds and disputes go to the owner, also after a handover.
- **Subscriptions (PR 5):** keep running there when a member joins. Before a handover they end or move: Stripe [copies customers and cards][copy] (up to 72 hours) but [not subscriptions][data]; we make those again on the old renewal date.

## The small set

Our proxy puts the company's id on everything it makes; callers can't set or change it. Every call by id first reads the object and checks that id; another company's id gives "not found". Unknown parameters are refused. No lists, customers, coupons or balance.

- **PR 1:** make, read and switch off a one-time payment link. Enough for a page with a buy button.
- **PR 4, apps:** make, read and expire a checkout; refund own payments, with today's approval and daily limits. For the shop, downloads and booking. A hacked app of B can then make checkouts and, once approved, refund B's sales. It can't see or touch A.
- **PR 5, subscriptions:** start, cancel, billing page.

**Names the customer sees:**
- Card statement: the owner's short name, then [the idea][desc] (we assume Apple and Google Pay too).
- iDEAL, [SEPA][sepa], Stripe's receipt: the owner. iDEAL can take a text per payment, but that [gives an error on cards][link], and a link offers both.
- The page, the product and our own receipt: the idea, "sold by (owner)", with the idea's support address.

## Data model

- `stripe_owner_account`: owner, mode, account, status. The row moves here from `stripe_account`, so every existing path sees "no account" and stays closed.
- `stripe_shared_company`: company, account, started, ended. Started in one statement, only if nobody else is or ever was in the company (the account secrets rule, without its override). A failed read means no.
- Webhook: no company for the account? Take the id from the payment; for a refund or dispute, from its charge. No id found: tell the owner, never an app.

## What breaks

| Risk | Cover |
|---|---|
| An invite accepted while sharing | accepting checks, in the same SQL statement, that sharing ended |
| The first company asks for an own account and gets the shared one back (our recovery step) | clear its company id at Stripe; new creation key |
| Company or owner deleted | links go off first |
| The monthly fee check reads one account per company | count by company id (PR 3); an agreed rate needs an own account |

Sharing saves [€2 per account in a month with a payout][price]. Without any verified account: no real payment in the EU, details come [before charges][eu].

## Build

| PR | What | Size |
|---|---|---|
| **1** | **Now, off in production.** Below | M |
| 2 | The way out: invite waits for Stripe, links swapped, owner gets old refunds and disputes | M |
| 3 | Monthly fee check by company, the €500 warning, skill texts. Then Stripe's yes, then on | M |
| 4 | Apps | M |
| 5 | Subscriptions, after a month without trouble | L |

**PR 1 (needs review):**
- Switch `SHARED_STRIPE`, "" in production. Migration with the two tables.
- "Use this for all companies only I'm in": owner signed in, account verified, nothing on it yet (read fresh). Its public name becomes the owner's.
- New file `stripe-shared.ts`, not the open proxy: `stripeWrite` live takes `POST /v1/payment_links` with the [price inside][adhoc], so product, price and link are one click. One-time, in euros; every link has a maximum number of sales, and all links of a company together stay under €1,000. Apps get no key.
- Webhook finds the company: its sales, refund and dispute emails, the fee on refunds. Refunding: in the owner's Stripe dashboard.
- While sharing, invites, handovers and client setup are refused, at sending and at accepting. `setupPayments` gives the own account; new links are made there, and sharing ends when the old links are off.
- Tests: two companies on one account can't read or switch off each other's link; a forged id is dropped; an invite and a start at the same moment; refund and dispute reach the right company; switch off: nothing changes.

**Dropped:** an idea as an app in one company (no own email, team or books; `move` leaves Stripe behind), and reusing details per company (a few minutes each time).

## Questions for Jan

1. One owner account instead of borrowing a company's: agreed?
2. May we send Stripe the question above?
3. €1,000 in total sales as the limit?

[multi]: https://docs.stripe.com/get-started/account/multiple-accounts
[copy]: https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve?copy-method=full
[data]: https://support.stripe.com/questions/data-that-can-be-copied-between-stripe-accounts
[desc]: https://docs.stripe.com/get-started/account/statement-descriptors
[sepa]: https://docs.stripe.com/payments/sepa-debit
[link]: https://docs.stripe.com/api/payment-link/create
[adhoc]: https://docs.stripe.com/changelog/basil/2025-07-30/ad-hoc-prices-for-payment-links
[price]: https://stripe.com/connect/pricing
[eu]: https://support.stripe.com/questions/2026-updated-verification-requirements-for-europe-faqs-for-platforms
