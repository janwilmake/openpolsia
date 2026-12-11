# Verify with Stripe once per founder

Design, 11 Dec 2026; nothing built. Links are Stripe's pages, read that day.

## Recommendation

**Keep one live Stripe account per company, and let the founder reuse their verified details for each new one. Don't build the shared account.**

- Stripe has this: [networked onboarding][net]. The founder signs in to Stripe with the same login, picks the person or business they verified before, and confirms. Identity and bank account come along.
- On paper our accounts qualify today (Stripe-hosted onboarding, a recent API version, on by default). **Nobody has checked that it shows up on our platform:** PR 0.
- Stripe: you ["must use separate Stripe accounts for projects, websites, or businesses that operate independently"][multi]. A shared default goes against that.
- A new *product* inside a company already needs nothing: all its apps use the company's account.

| | 1. Shared account | 2. Account each, details reused | 3. Mix |
|---|---|---|---|
| Company 2 | 0 clicks | sign in, pick, confirm (about 1 minute, to measure) | either |
| Several businesses, one owner | only if they are really one business | [allowed][multi], also with the same tax ID | both rules |
| Two legal entities | no: [one tax ID per account][multi] | picked per company | own account for the second |
| Hold, dispute, closure | hits every company | hits that account | hits all sharing companies |
| Code | webhooks, API, fees, books and handover rebuilt | small | all of 1, plus a choice to get wrong |
| Cost to us | lowest | as today, at list price: [€2 per account in a month with a payout, plus 0.25% + €0.10 per payout][price] | between |

In all three [Stripe carries the losses][risk], as set today, and an account's [country can't change][hosted].

**Separate accounts can't be zero clicks.** Reuse [doesn't work through the API][net], and Stripe [doesn't let us read identity details back][hosted] to prefill them. Collecting them ourselves would [make us liable for losses][ctrl].

## What the founder sees

- **Company 1:** as today: country, then Stripe's form (about 5 minutes).
- **Company 2:** a card, "Take payments with the Stripe details you already have". Stripe opens: sign in with the same email, pick yourself or your BV, confirm. Stripe may ask for something extra.
- **A company with its own Stripe:** the same card, "Use other details": pick another entity at Stripe or fill in a new one.
- **A client's company:** `setupPayments for`, as today: the client gets the link. If the company sits under another one, the card first asks "Yours or your client's?", with nothing preselected.
- **Several verified entities:** no stored default. Stripe lists each entity once; the founder picks. We ask the country only when their accounts differ.

## Data model

- `stripe_account` stays one row per company and mode with a unique account, so webhooks, keys, API, fees and finances don't change.
- New: `country`, and `profile_applied_at`. Reuse [copies company 1's public name, website, statement descriptor and branding][net]. We put the new company's own back, read it back, and only then open live payments (the cron retries).
- **Migration:** additive. Companies that are live keep their account and count as applied: no pause, no new verification.
- **Switching later (PR 3):** a new table, `stripe_account_other`, holds a second account (`next` or `past`). The new one is verified beside the old; once it can charge, new checkouts use it. The old one stays for refunds, disputes and running subscriptions. Stripe [copies customers and cards, not subscriptions][copy].

## What a shared account would break

| Area | Why |
|---|---|
| Webhooks | Routed by account alone. Renewals, disputes and payouts don't name a company, so every object needs a tag or map |
| API isolation | The account is the wall, and answers pass unfiltered. 90 allowed paths would need ownership checks; one miss shows or refunds company B's customers to a team member of A |
| What customers see | One public name, support contact and branding; a [suffix per payment works for cards only][desc] |
| Fees | The monthly check reads the whole account; a company's own rate is a Stripe rule per account |
| Books | Payouts arrive as one sum, with A's refunds taken from B's sales |
| Handover, sale | Customers copied and subscriptions made again, every time. Today an account in the client's name simply goes along |
| Client's company | One wrong default pays a client's sales to the agency's bank |

## Risks of the recommendation

| Risk | Covered by |
|---|---|
| Reuse isn't offered on our platform | PR 0 before any code; if not, Stripe support |
| Customers see company 1's name | Live stays closed until the profile is right (PR 1) |
| Founder signs in with another email | The card names the email of the earlier account |
| Our prefill hides an entity ([it must match][net]) | Prefill the country, never identity or business type |
| Identity [stays in sync][net]: changing "me" to "my BV" changes every account sharing it | The card says it: a BV is a new entity, not an edit |
| Agency picks its own details for a client | The question and `for`; we can't see which entity was picked |
| Handover or sale, payments in the maker's name | Blocked, as today; PR 3 lets the new owner verify their own |
| Stripe doubts the person, not one company | Not covered: we assume it can touch all their accounts |

## Build

| PR | What | Size |
|---|---|---|
| 0 | No code: check networked onboarding and bank account collection in Connect settings; open a second account for one founder; note steps, time and what is copied | 30 min |
| 1 | Profile put back after onboarding, live gate, migration (needs review) | M |
| 2 | The card, country reuse, "yours or your client's?", texts, skills | S |
| 3 | Second account and switching, also for handovers; the monthly fee check reads both (needs review) | L |

## The flat 10% fee

It has no start in code yet: `FEE_FLAT_FROM` is empty in production, so the brackets apply. TODO.md plans **1 Feb 2027, 00:00 UTC**: a deploy before it, and Stripe's pricing rule changed by hand around that minute. The brackets stay a ceiling through March 2027. PRs 1 and 2 don't touch it; a shared account would.

## Questions for the founder

1. Is about a minute at Stripe per new company good enough? Zero clicks means the shared account.
2. Can you do PR 0 with a company of yours that isn't live yet?
3. Is €2 a month fine for tiny companies? At 10% that takes at least their first €20 of monthly sales.
4. PR 3 now, or when the first company needs it?

[net]: https://docs.stripe.com/connect/networked-onboarding?accounts-namespace=v1
[multi]: https://docs.stripe.com/get-started/account/multiple-accounts
[price]: https://stripe.com/connect/pricing
[risk]: https://docs.stripe.com/connect/risk-management
[hosted]: https://docs.stripe.com/connect/hosted-onboarding?accounts-namespace=v1
[ctrl]: https://docs.stripe.com/connect/migrate-to-controller-properties
[copy]: https://support.stripe.com/questions/data-that-can-be-copied-between-stripe-accounts
[desc]: https://docs.stripe.com/get-started/account/statement-descriptors
