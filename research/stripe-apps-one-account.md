# Apps that use Stripe's API, without a new account each

Research, 11 Dec 2026. Nothing built. Follows [the plan for solo companies](stripe-once-per-founder.md).

## 1. Small apps in one company: works today

A company's apps already share its Stripe account: checkout, subscriptions, billing page, refunds. No platform code, no new verification. Each app needs its own names set and a check that a payment is its own.

| | What happens |
|---|---|
| Checkout page | [The app's name and logo][brand] on top; the account's name in the terms |
| Card statement | Subscriptions: [the app's own name][product]. One-time: [the account's short name, then the app][desc] |
| Receipts, iDEAL, billing page | The account's name and support address. The billing page shows all of one customer's subscriptions: make a customer per app |
| **Events** | **Every app gets every app's payments.** An app that only looks at a user id gives access for another app's sale. Each must check its own mark |
| Keys | One hacked app can read all apps' customers, and refund if approved (3 a day) |
| Moving an app out, or selling it | Domain, data and secrets go along; customers and subscriptions don't. Cards [can be copied][copy], subscriptions are made again |
| Moving an app in | Refused if its name is taken (many are called `site`) or above 200 data objects |

Fits small projects of one owner, not a product that gets a team or a buyer. Stripe's rule on [separate businesses][multi] stays the same open question.

## 2. A key on the shared account that only reaches its own company

Possible for a short list, not for all of Stripe. We keep which object belongs to which company; any other id gives "not found". Unknown parameters are refused.

| Request | What we check | Size |
|---|---|---|
| Checkout | Our mark on payment and subscription; price and customer its own | M |
| Customer | Made through us, one per company, even for the same person | S |
| Refund | Its own payment; approval and daily limit per company | S |
| Subscription, seats | Its own; read, change seats, cancel | M |
| Billing page | Its own customer, with a page setting we make | S |
| Events | Sent to one company, found by payment, customer or subscription; unknown: to the owner, never to an app | M |
| Lists, search, all events, balance, coupons, settings | Refused, except lists within its own customer. Lists [can't filter][list] on our mark; [search][search] runs behind, and an "or" gets around an added filter | – |
| Charging a saved card, extra invoice amounts | Refused: a hacked app could charge any amount | – |

Together: one-time payments **M** (PR 4 of the plan), subscriptions **L** (PR 5).

**Can't be made safe:** a pause by Stripe or many disputes hit every company on the account; the owner's name stays on receipts and the billing page; subscriptions don't move in a handover.

## 3. Recommendation

| App | Where | Build | Extra checks at Stripe |
|---|---|---|---|
| Small project | One verified company | S per app | 0 |
| One-time top-ups, own company | The shared account | PR 4, M | 0 |
| Subscriptions, own company, still small | The shared account | PR 5, L | 0 |
| Metered billing, saved cards, a team, or above the sales limit | Its own account | nothing | 1 |

1. Now: part 1 for the small ones.
2. Then PR 4 (also every founder's shop, downloads and bookings). PR 5 after a month without trouble.
3. Maybe: a new name when moving an app (S to M), so a second `site` can join.

Subscribers on another Stripe account keep paying there until they move. Not tested: checkout names through our proxy, and copying cards into a founder's account.

[brand]: https://docs.stripe.com/api/checkout/sessions/create?query=branding_settings
[product]: https://docs.stripe.com/api/products/create
[desc]: https://docs.stripe.com/get-started/account/statement-descriptors
[copy]: https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve?copy-method=full
[multi]: https://docs.stripe.com/get-started/account/multiple-accounts
[list]: https://docs.stripe.com/api/subscriptions/list
[search]: https://docs.stripe.com/search
