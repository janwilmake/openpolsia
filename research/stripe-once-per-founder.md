# Solo companies sell through their owner's Stripe account

Plan, 11 Dec 2026. PR 1 to 3 are built and live since 12 Dec (#470, #472, #474), switched on for one test company of ours (`SHARED_STRIPE`); for every founder after that test. A company where only its owner can act sells through the owner's verified account, with no setup. It gets its own before anyone else joins.

## Update 17 Dec 2026: the whole API (Jan)

The small set, the €1,000 limit and the per-company confirm are gone. Below this section is the history.

- **Routing:** a solo company's live keys (the AI's and its apps') reach the owner's account, as if it were the company's own: the whole proxy allowlist, any currency, subscriptions, coupons, promotion codes, the billing portal, refunds. The proxy decides per request (`sharedRoute`): no own account in use, nobody else ever in it (the database and the company's own record, `onlyItsOwner`), not a client's, no rate of its own. Every protection stays: approvals (every live AI write, an app's giveaways and refunds), refund caps, rate limits, logs.
- **Not kept apart:** solo companies of one founder can read and change each other's objects on that account, and see each other's Stripe data. Jan accepts it (17 Dec, again after two reviews asked for isolation): it is all the founder's, as if they did it in the Stripe dashboard; filtering by tag was much heuristic code for no real protection. A prompt rule (launch skill, stripeRead/stripeWrite) asks each company's AI to keep to its own objects and to limit coupons to its products (promotion codes work across the account). On the owner's account the proxy marks each payment and balance transaction with `openpolsia_company` (a subscription's payment by its event, a refund or dispute by its payment) and names the asking company in the `openpolsia-company` header: the bookkeeping, customers and portal templates keep to their own rows and customers with it.
- **Tag:** every create gets `metadata[openpolsia_company]`, also where Stripe passes metadata on (a checkout's payment, subscription or setup; a payment link's; a price's new product; a schedule's phases). A caller can't set, change or unset it (`protectTag`). The company's name goes after the owner's on card statements unless the caller set a text.
- **Sharing starts** at the first live write through the owner's account that makes or changes something, once it is tagged; not at reads (the bookkeeping app reads every night), a preview or a tax calculation. Sharing again keeps the first date. From then on invites wait, with the warning: what was sold stays on the owner's account and running subscriptions keep charging there (Stripe doesn't move customers or subscriptions).
- **Own account verified:** keys go there at once; old-kind links (before 17 Dec) are made again there as before; links made through the proxy are not (copying them was a rabbit hole: settings, duplicates, open checkouts). Sharing ends and the held invite goes out. The owner's email lists what keeps running on the owner's account (active payment links with their URLs, subscriptions, open invoices; read before sharing ends, and said when it couldn't be read): their sales still reach the company's apps but are paid to the owner. To move a link the company's AI makes a new one; the old one is switched off through the AI of any company still on that account, or Stripe support (the Express dashboard can't).
- **Refused after someone joins:** live requests say why (someone else is or was in it) and to `setupPayments` with own.
- **Events:** by the tag on the object, or its parent (charge to payment, payment to invoice or checkout, invoice to subscription). Untagged: nobody's. A company that moved on (someone joined, its own account, a handover) still gets the events of its own objects there (a subscription that keeps charging); the owner hears about the money. Deleted: nobody's but the owner's.

## The two checks first

**1. Is the small allowed set safe? Not if we borrow a company's account; yes with one change.** That company's own key is open: its apps, team and books list every payment on the account, so they would see, and could refund, the other companies' customers. **The change: the shared account belongs to the owner, not to a company.** No key lists it. An established company keeps its own account, out of reach. What stays: stolen cards or disputes in one idea can pause payments for all ideas on the shared account. The limit below only keeps that small.

**2. Does Stripe allow it? Not clear; we build it and turn it on (Jan, 11 Dec).** Stripe's rule: ["You must use separate Stripe accounts for projects, websites, or businesses that operate independently from one another."][multi] No amount, and no definition of "independently". Our reading: one person or BV testing several offers, named as the seller everywhere, is one business. An idea with its own team or real revenue isn't. Hence the limit.

The risk: Stripe may read it differently and ask for separate accounts, or pause the shared one. Then we turn sharing off and the founder opens a few verified accounts ahead, one per idea (not tested yet).

## What the founder sees

1. **Once:** "Use this account for all companies only I'm in", on a verified account without sales. One click if there is one; otherwise the usual few minutes, one last time.
2. **A voice idea:** Claude makes the company, the page and one payment link. The founder opens the confirm link, sees "Sold by (your name or BV), not for a client" and the price, and confirms. Live.
3. **The first invite:** "This company first needs its own Stripe account: a few minutes, here." The invite goes out by itself when Stripe is ready. In a hurry: switch live payments off and invite now.

## When it needs its own account

Before: a member or admin joins, a handover, a client's company, another legal entity. Also at €1,000 in total sales (our number; Claude warns at €500), or for anything outside the small set.

**Do we set up all Stripe data a second time?** The founder: only the verification. The rest:

- **Products, prices, links:** we make the links again on its own account and switch the old ones off; the old page says where to pay now. Claude puts the new links on the site.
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
| An invite accepted while sharing | the database itself refuses a member or a new owner |
| The first company asks for an own account and gets the shared one back (our recovery step) | clear its company id at Stripe; new creation key |
| Company or owner deleted | links go off first |
| The monthly fee check reads one account per company | count by company id (PR 3); an agreed rate needs an own account |

Sharing saves [€2 per account in a month with a payout][price]. Without any verified account: no real payment in the EU, details come [before charges][eu].

## Build

| PR | What | Size |
|---|---|---|
| **1** | The base, off in production. Below | M |
| 2 | The way out: invite waits for Stripe, links swapped, owner gets old refunds and disputes | M |
| 3 | Monthly fee check by company, the €500 warning, skill texts. Then on | M |
| 4 | Apps | M |
| 5 | Subscriptions, after a month without trouble | L |

**PR 1 (needs review):**
- Switch `SHARED_STRIPE`, "" in production. Migration with four tables: the two above, the links and whose each payment is.
- "Use this for all companies only I'm in": owner signed in, account verified, nothing on it yet (read fresh). Its public name becomes the owner's.
- New file `stripe-owner.ts`, not the open proxy: `stripeWrite` live takes `POST /v1/payment_links` with the [price inside][adhoc], so product, price and link are one click. One-time, in euros; every link has a maximum number of sales, and all links of a company together stay under €1,000. Apps get no key.
- Webhook finds the company: its sales, refund and dispute emails, the fee on refunds. Refunding: in the owner's Stripe dashboard.
- While sharing, invites, handovers and client setup are refused, at sending and at accepting. `setupPayments` gives the own account; new links are made there, and sharing ends when the old links are off.
- Tests: two companies on one account can't read or switch off each other's link; a forged id is dropped; an invite and a start at the same moment; refund and dispute reach the right company; switch off: nothing changes.

**Dropped:** an idea as an app in one company (no own email, team or books; `move` leaves Stripe behind), and reusing details per company (a few minutes each time).

## Decided

- One account of the owner, for every founder the same. Turned on for everyone (`SHARED_STRIPE` = `on`) once the live test is done: sale, refund, and the fee returned.
- The owner confirms "sold by (name or BV), not for a client" per company, never for all at once.
- Open: €1,000 in total sales per company; Jan hasn't confirmed the number. It is one constant.

## Update 2026-12-27: what was sold follows a company move

Objects on the founder's account carry the id of the company that sold them, and events are delivered by it. After a move that id is the old company's. Nothing at Stripe is changed for it: `stripe_shared_company.moved_to` names the company its sales moved to (migration 0213), written in the same batch as the rest of the payments switch (`stripe-move.ts`, `founders`), only between two companies of the owner of that Stripe account. Every read resolves through it (`stripe-sharing.ts` `nowOf`): events, refunds, disputes, the fee check, old links. The rows outlive the old company; several moves in a row are followed; an undo clears it.

[multi]: https://docs.stripe.com/get-started/account/multiple-accounts
[copy]: https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve?copy-method=full
[data]: https://support.stripe.com/questions/data-that-can-be-copied-between-stripe-accounts
[desc]: https://docs.stripe.com/get-started/account/statement-descriptors
[sepa]: https://docs.stripe.com/payments/sepa-debit
[link]: https://docs.stripe.com/api/payment-link/create
[adhoc]: https://docs.stripe.com/changelog/basil/2025-07-30/ad-hoc-prices-for-payment-links
[price]: https://stripe.com/connect/pricing
[eu]: https://support.stripe.com/questions/2026-updated-verification-requirements-for-europe-faqs-for-platforms
