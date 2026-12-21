# Public revenue

21 Dec 2026. A company's owner can show its revenue publicly, like TrustMRR, built in. The numbers come from the company's own Stripe account and are read by the platform every day; nobody types them in. Our founders have Express connected accounts with no API key of their own (stripe-connect.ts), so this is their only way to show revenue read from Stripe.

## The switch

- "Show revenue publicly", on the company page (`/dashboard/<company>`), the owner only (`POST /api/company/<id>/revenue-public`, same origin, signed in). Not an admin, a member or the AI: no MCP tool or field sets it; `companyOverview` says when it is on, with the link.
- Off by default. Before it goes on the owner reads what it does (a confirm with `revenueConfirmText`); the request must say `agreed: true`.
- D1 `revenue_public` (migration 0190): `on_at`, `on_by`, the text agreed, `off_at`, `off_by`, `snapshot_at`, `tried_at`. In the company's activity (`company.revenuePublic`).
- Shown only while `on_at` is set and `on_by` is still the company's owner. A handover (handover.ts, in its batch) sets `on_at = NULL`, `off_by = 'handover'`, so handing the company back doesn't turn it on again without new consent; the daily run does the same for any row whose owner changed.
- Off: every view reads the row first, so the page, JSON and badge are gone at once (a browser may keep its copy up to 60 s). The company object's numbers, frozen months and last-try state are deleted (`clearRevenueStorage`), so the owner's card never speaks of numbers the page doesn't show. Turned on again within an hour of a run that worked, it doesn't read Stripe again; the daily run does. Off also deletes the frozen months, so turned on again later the closed months are taken again as of that day (only the owner can do this).
- While on, the owner's card shows when the numbers were read, or why they couldn't be ("Couldn't be computed at …: More than 5,000 payments …").

## The numbers

Computed in the company's Durable Object (its EU or default region), one computation at a time. Each run reads only from the first month that isn't frozen yet (usually the previous and the current month), and subscriptions only when the month has no MRR yet: at once when the switch goes on, then daily in the 07:00 UTC cron (`refreshPublicRevenue`, up to 500 companies, the longest untried first by `tried_at`). The object keeps its last try and last failure (`revenuePublicState`); within an hour of a failure it doesn't try again. A page view never computes: no snapshot yet is "Not computed yet" (503). The edge keeps a copy for an hour, under a key that changes each time the switch goes on.

Read as the platform (`STRIPE_CONNECT_LIVE_KEY`, live mode only) from the company's live account, plus its own payments on the founder's shared account (stripe-owner.ts `sharedChargesOf`: tagged `openpolsia_company`, or placed by an event):

| What | How |
|---|---|
| Currency | the account's `default_currency` (`GET /v1/accounts/<id>`) |
| Revenue per month | charges created in the month that went through (`paid`, live), `amount_captured − amount_refunded − lost disputes`, valued at the charge's balance transaction when it settled in the default currency (Stripe's own conversion). Another settlement currency: not counted |
| Paying customers | people with something kept that month. One person per Stripe customer, billing (or receipt) email, or card fingerprint; keys seen on one payment join (a guest who paid 5 times with one card is one person). Payments with none of the three are one person together |
| MRR | active subscriptions in the default currency, also those set to cancel at the period's end: unit amount × quantity per month (day, week, year scaled), minus discounts still running: the subscription's (on the items its coupon `applies_to`) and each item's own. On 2026-02-25.clover a discount names its coupon by id (`source.coupon`): read with `GET /v1/coupons/<id>` (`expand: applies_to`), once per account. Past-due, unpaid, paused and trialing subscriptions are not counted. Tiered, metered and fractional-cent prices, another currency, or a coupon that can't be read: the subscription is left out of MRR and counted in `notCounted.subscriptionsNotInMrr` |
| Months | the last 12 finished months, UTC, and the current month as a range. A month closes 10 days after it ends (late SEPA, ACH and Bacs payments, late captures): then it is published as of that day and frozen in the object (`revenuePublicFrozen`), never computed again; later refunds and lost disputes don't show unless they pass 10% of it. Until it closes, a range ("settling") |
| MRR on | taken once a month, at the first run of the month (the daily run on the 1st; or when the switch goes on), frozen for the month, shown as "MRR on <day>". Subscriptions with `pause_collection` are not counted and are listed as paused |

Why charges and not balance transactions: a refund or lost dispute belongs to the month of its sale, so a month says what was sold then and kept, and a single list gives each payment's app and customer. Each charge's own balance transaction still gives the default-currency value. Stripe's "lost" disputes only. One still open isn't subtracted until it is lost.

Limits: 5,000 payments in 13 months per account (50 pages of 100) and 2,000 active subscriptions; more fails the snapshot (the reason on the owner's card) and keeps the old one. Invoices are read only when a payment has no app tag but a payment intent (it may come from an invoice), up to the same 5,000; past that the rest counts as "other".

## Privacy

Totals only, rounded; single payments or customers are made hard to work out, also by comparing one day's numbers with the next. Not impossible: someone who buys in the same month knows their own part and can narrow down the rest, so the rules aim to keep that guess wide. No payment, customer, email, name or id is in the output, and no account id or hash of one (a hash would link two companies to one owner). PRIVACY_RULE (payments/revenue.ts), the owner's confirm text and /privacy say the same:

- A month is published 10 days after it ends and then frozen (later refunds not shown); the current month and one still settling only as a range, with "fewer than 5" for 0 to 4 customers. A daily snapshot then never shows one day's payment or refund.
- After freezing, refunds on that month's payments (`/v1/refunds` since the last run) and its lost disputes are added up per month. Disputes open when the month froze, or opened after, are followed and read again each run until they end; only a lost one counts, a won one is dropped. Payments a month didn't count when it froze (a bank debit still pending, a payment not captured yet) are kept by id (`uncounted`): their later refunds and disputes leave the month alone. Their balance transaction can't tell: Stripe makes it, pending, when a debit goes to the bank, not when it succeeds. Past 10% of the published value the month is a range marked "revised" (and its parts too), so bought revenue refunded later doesn't stay exact.
- An open month (current, settling) lists no per-app parts: a part appearing would tell that an app made its first sale; the split shows once the month closes.
- Months that closed before the switch went on again (a run had worked before but nothing is frozen: off and on, a handover) are frozen as ranges, never exact after the fact; the same after the account's default currency changes.
- MRR once a month, frozen: a new or cancelled subscriber doesn't show the next day. Only subscriptions that paid an invoice of more than 0 whose payment is kept (its charge read, not refunded in full or disputed) and were active (not trialing) 14 days before the day it is taken; the rest go to "not counted in MRR". The month MRR was last taken in is kept across a clear (`revenuePublicMrrMonth`): taken again in that month (off and on, another default currency) it is a range until the 1st. A subscription someone pays for themselves still counts: it costs them only Stripe's fees, and no rule here catches that.
- Every amount (a month, a part per app, MRR) is rounded to 2 significant figures (€716 → €720).
- Counts in bands: "fewer than 5", 5–9, 10–19, 20–49, 50–99, 100–199, then 2 significant figures. Subscribers the same.
- Exact only when at least 5 people make it up, the largest holds at most 20% and the top two at most 35%; else a range (`under €100`, `€100–€500`, `€500–€1,000`, `over €1,000`, in the currency's whole units): a month, MRR (per subscriber), an app's part. When one part of a month is a range, every part of that month is. Five equal buyers are a range (the top two hold 40%).
- The checks hold the reviewers' attacks as regression tests: a daily MRR diff, a late refund in a published month, one dominant buyer among five, a buyer holding 25% among six, a refund past 10% after freezing, a re-enable, a new or unpaid subscription.

## Per app

The platform sets `metadata.firmkit_app = <app>` where it makes or forwards the Stripe call for an app, and only there:

- **stripe-proxy.ts**: every create made with an app's own key (`env.STRIPE_KEY`, holder `app:<app>:<env>`). It goes on the object and where Stripe passes metadata on: Checkout's `payment_intent_data` or `subscription_data`, a payment link's (one-time or recurring, from its prices; on the founder's shared account the prices `tagCreate` read already), the payment intent itself. Untagged, counted as "other": a schedule `from_subscription` (Stripe takes nothing else then); a place that already has Stripe's 50 metadata keys; a payment link whose price id isn't one Stripe makes (nothing read), or whose prices couldn't be read on the app's own account (sent untagged; with an Idempotency-Key a 503 instead, since its first send may have been tagged). A retry under the same Idempotency-Key that Stripe refuses (`idempotency_error`) because the tag made it differ from its first send (sent before the tag shipped, or untagged then) is sent once more without the tags the proxy added, so it gets Stripe's first answer. A bare or empty `metadata=` (which clears the tag) is stripped only on what carries it (checkout sessions, payment links and intents, subscriptions and schedules, invoices, charges, and their actions such as `/capture` or `/increment_authorization`); on customers and the rest it works as Stripe says. `POST /v1/invoices/<id>/attach_payment` (which could put an untagged payment on an app's invoice) isn't in the proxy's allowlist, so it is refused for every key.
- Any caller's own `firmkit_app`, at any depth, and, on what carries the tag, every "unset all metadata" (`metadata=`, `payment_intent_data[metadata]=`), which would drop it, are taken out first (`protectAppTag`), on every account, also on updates, and named in the `openpolsia-stripped-params` header: an app can't claim another app's sales, and nothing can clear or move one.
- A subscription's payments carry no metadata. They are counted for the app named in their paid invoice's `parent.subscription_details.metadata` (the subscription's metadata when the invoice was made) or the invoice's own.
- **Other sales**: payment links and invoices the AI makes (`stripeWrite` acts for no app), anything from before this shipped, and the founder's own Stripe dashboard.
- An app can't reach Stripe around the platform for the company's account: Express accounts have no keys and the platform's keys never leave the Worker. An app that brings another Stripe account's key (a secret) charges that account, which isn't counted at all.
- **Open Access** (pay per call, #868): its top-ups are direct charges on the connected account made by the platform; they set `metadata[firmkit_app]` (and `payment_intent_data[metadata][firmkit_app]` for a Checkout) to the app's name.

## The statement and its signature

App Provenance (https://github.com/janwilmake/app-provenance, #867): an in-toto Statement v1 in a DSSE envelope, Ed25519 over DSSE's pre-authentication encoding, keys at `/.well-known/provenance-keys.json`.

```json
{
  "_type": "https://in-toto.io/Statement/v1",
  "subject": [{ "name": "https://firmkit.ai/revenue/<slug>", "digest": { "sha256": "<sha256 of the predicate's JSON>" } }],
  "predicateType": "https://github.com/janwilmake/app-provenance/revenue/v1",
  "predicate": {
    "operator": "firmkit.ai",
    "company": "<slug>",
    "period": { "from": "2025-12", "to": "2026-11", "current": "2026-12" },
    "currency": "eur",
    "months": [{ "month": "2026-11", "state": "closed", "asOf": "2026-12-11", "revenue": { "kind": "rounded", "amount": 72000, "text": "€720" }, "customers": "5–9",
                 "apps": [{ "app": "shop", "revenue": { "kind": "range", "min": 50000, "max": 100000, "text": "€500–€1,000" } }],
                 "other": { "kind": "range", "min": 10000, "max": 50000, "text": "€100–€500" } }],
    "mrr": { "asOf": "2026-12-01", "revenue": { "kind": "rounded", "amount": 13000, "text": "€130" }, "subscriptions": "5–9" },
    "counted": "...", "privacy": "...", "notCounted": { "otherCurrencyPayments": "fewer than 5", "subscriptionsNotInMrr": "0", "pausedSubscriptions": "0" },
    "computedAt": "2026-12-21T07:00:00.000Z"
  }
}
```

Amounts are in the currency's smallest unit, like Stripe's. Signed through `revenueSigner` (payments/revenue.ts) with App Provenance's `signingKey` and `signStatement` (key `PROVENANCE_KEY`, the same key and JWK Set at `/.well-known/provenance-keys.json` on both brand sites as its deployment statements). Without a usable key nothing is signed and the JSON says `signed: false`; never an unsigned statement presented as signed. The page says "Signed by <brand> with key <kid>", never that the numbers can't change.

To check one: `node scripts/revenue-provenance-verify.js https://openpolsia.com/revenue/<slug>`. It follows `Link: rel="revenue"` to the JSON and checks the envelope like the spec's verify.js does (DSSE PAE, Ed25519, keys only from the operator's own site, a retired key only for statements before its exp), plus the revenue/v1 predicate: the subject is the page and its digest the predicate's sha256, `computedAt` required (a warning past 48 hours, a failure past 7 days), and `rel` matched as the exact type "revenue". A page whose slug or brand changed answers "not computed yet" until a snapshot is made for its new address. The spec's verify.js itself checks only deployment/v1 statements and refuses this one ("not a deployment statement").

## How to check

- `https://<site>/revenue/<slug>.json`: `statement` (the in-toto statement), and `envelope` and `keys` when `signed` is true. Every answer of the page carries `Link: <https://<site>/revenue/<slug>.json>; rel="revenue"`.
- Verify `envelope.signatures[].sig` (Ed25519, base64) over `PAE("application/vnd.in-toto+json", payload)` with the key in `keys` whose `kid` is the signature's `keyid`; the decoded payload is the statement. `subject[0].digest.sha256` is the sha256 of `JSON.stringify(predicate)`.

## Pages

- `/revenue/<slug>`: "Revenue read by <brand> from the company's Stripe account. Updated <time>.", months (each "as of <day>", "settling" or "so far"), "MRR on <day>", per app, "Where these numbers come from", the site's footer. `.json` and `.svg` (a badge "revenue (Stripe)": the month's MRR, else the last closed month). No script. On the company's own brand site; the other brand's `/revenue/<slug>` answers 301 there.
- Not in the sitemap or llms.txt: there is no public list of companies yet (a separate opt-in later).
