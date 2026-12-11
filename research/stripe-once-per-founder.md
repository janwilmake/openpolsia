# A new idea takes money with nothing to set up

Design, 11 Dec 2026; nothing built. Links are Stripe's pages, read that day.

## Recommendation

**Don't let a company borrow its owner's account. Give the founder a few spare verified accounts instead.**

Jan tried Stripe's reuse of verified details: it works, but takes a few minutes (which email, a code by text, pick an account). So do that **before** the idea, a few at a time. A new company takes a spare: its own account from the start, nothing shared, nothing to move later.

Not proven: that several go quickly in one sitting, and that Stripe accepts an account opened before its idea. PR 0 tests both.

## What the founder sees

1. **Once, at a desk:** "Keep 3 accounts ready for new ideas." Sign in to Stripe, pick yourself or your BV, confirm; repeat.
2. **A voice idea:** Claude makes the company and page, takes a spare, gives it the idea's name, site, support address and statement text, and makes the product and checkout. No Stripe screen.
3. **The first invite:** nothing happens. The account was the company's own all along.
4. **One spare left:** Claude says so once. None left: today's reuse flow, and the card names the email to use.

**A second blocker in every option:** each live change by Claude waits for a click on a confirm link: product, price and payment link are three. Proposal: those three run at once when there is no discount or trial.

A company under another one never takes a spare by itself: Claude first asks "yours or your client's?". A handover still needs the new owner's own account, as today.

## The three ways

| | Borrow the owner's account | Idea as an app in one company | Spare account |
|---|---|---|---|
| Setup per idea | none | none | none, if one is left |
| First invite | new account, then move | they see every idea there | nothing |
| Own email, team, books, weekly review | yes | no (own site, sign-ups, analytics: yes) | yes |
| One idea's disputes | hit every idea | hit every idea | mostly stay there (see Risks) |
| €2 per [month with a payout][price] | saved | saved | paid, as today |
| New code | large, permanent | none | small |

The middle one stays right for tiny tools under one name. But `move` takes only the app and its data: products, customers and subscriptions stay on the old company's Stripe, and renewals keep reporting there.

## Why not borrow

**Smallest set:** make products, prices, payment links and checkout sessions; read or expire a session, refund and cancel by id; the billing page for an own customer; own events. No lists. That runs the launch, shop, download and booking recipes, not invoices, books, the client portal or the customer list.

**Safety:** our proxy records each object's company, checks every id, and follows session → payment → subscription → renewal → dispute. Done right, a hacked app of B can't read or refund A. It can still run stolen cards or fake offers through the same account, and Stripe may then stop A's sales too.

**The first invite:** account secrets switch off in an instant; payments can't. The own account must be verified *before* the invite can be accepted, so the few minutes come back at a worse moment. The same before a handover, for a client or another legal entity. Then new sales go to the new account, old links and open checkouts close, and the old account stays for refunds and renewals, for the owner's eyes only.

**"Do we set up all Stripe data a second time?"** With spares: no. With borrowing:

- Products, prices, payment links: again, automatic, in seconds; with new ids and links.
- Customers and saved cards: Stripe [copies them][copy], started by us in its dashboard; hours, up to 72.
- Subscriptions: [not copied][data]. We make them again, first charge on the old renewal date. Letting them run out on the old account is safer.
- The founder: only the verification, a few minutes. Old payments, refunds and disputes stay where they were.

**The name customers see while borrowing:**

| Payment | The idea's own name? |
|---|---|
| Checkout page | yes, [per session][session]; not for a payment link |
| Card (we assume Apple and Google Pay too) | half: the owner's prefix, then [the idea's][desc] |
| Card subscription; one-time iDEAL | yes: [on the product][desc]; [per payment][ideal] |
| SEPA, also iDEAL subscriptions | no: the [account's business or legal name][sepa] |
| Stripe's receipts, billing page, support address | no: per account |

**Stripe's rule:** ["you must use separate Stripe accounts for projects, websites, or businesses that operate independently"][multi]; one legal entity may have several. The [services agreement][ssa] adds that account details must be kept current. Neither gives an amount or defines "independently". **Our reading:** several products under one name, site and support address are one business. An own brand with own customers is not. So borrowing fits only a test, with a limit: own account at the first subscription, €500 in sales or 60 days, whichever comes first. Those numbers are ours.

## Data model

- New `stripe_spare`: account, owner, country, label ("me", "my BV"), status, made at. Taking one: read fresh from Stripe, then one transaction removes the spare and adds the usual `stripe_account` row, so two ideas can't get the same one. Live companies keep theirs: no pause.
- `stripe_account.profile_applied_at`: live opens only once the idea's name and statement text are read back from Stripe. Needed for today's reuse too: it [copies the first company's][net].

## Risks

| Risk | Covered by |
|---|---|
| Stripe dislikes accounts opened ahead | ask in writing; describe them honestly; only a few per founder |
| A new name and site trigger a review | PR 0; no live checkout until Stripe says the account works |
| In Europe [features stop after 180 idle days][idle] | daily check; signing in counts as activity |
| Private instead of BV | the label; Claude asks when both are ready |
| Debt of one account taken from another | not covered: the [agreement][ssa] allows it, also today |

## Build

| PR | What | Size |
|---|---|---|
| 0 | No code. Jan opens 2 spares in one sitting, timed. We rename one, take and refund €1 by card and iDEAL, look again after a week, and ask Stripe | 1 h |
| 1 | Profile applied and read back, live gate (needs review) | M |
| 2 | Spares: making, checking, taking one; texts and skills (needs review) | M |
| 3 | Product, price and payment link live without a click (needs review) | S |

If PR 0 fails: keep today's reuse flow with the email named, and tiny ideas as apps. Borrowing only after Stripe's written yes, one-time payments only.

## Also asked

- **No verified account yet:** no real payment in the EU: Stripe needs a new account's details [before charges are enabled][eu]. Until then: sign-ups and test mode.
- **Fees:** no change with spares; borrowing needs the monthly check and any agreed rate split per payment. The flat 10% is planned for 1 Feb 2027, 00:00 UTC (TODO.md), but `FEE_FLAT_FROM` is still empty.

## Questions for Jan

1. Will you do PR 0, with real accounts in your name or the BV's?
2. May Claude make a live product, price and payment link without your click?
3. Three spares, or more for you?

[price]: https://stripe.com/connect/pricing
[copy]: https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve?copy-method=full
[data]: https://support.stripe.com/questions/data-that-can-be-copied-between-stripe-accounts
[session]: https://docs.stripe.com/api/checkout/sessions/create
[desc]: https://docs.stripe.com/get-started/account/statement-descriptors
[ideal]: https://docs.stripe.com/payments/ideal
[sepa]: https://docs.stripe.com/payments/sepa-debit
[multi]: https://docs.stripe.com/get-started/account/multiple-accounts
[ssa]: https://stripe.com/legal/ssa
[net]: https://docs.stripe.com/connect/networked-onboarding?accounts-namespace=v1
[idle]: https://docs.stripe.com/connect/dashboard/review-actionable-accounts
[eu]: https://support.stripe.com/questions/2026-updated-verification-requirements-for-europe-faqs-for-platforms
