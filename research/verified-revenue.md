# Verified revenue

21 Dec 2026. A company's owner can show its revenue publicly, like TrustMRR, built in. The numbers come from the company's own Stripe account and are read by the platform, so nobody can type in a number. Our founders have Express connected accounts with no API key of their own (stripe-connect.ts), so this is their only way to show verified revenue.

## The switch

- "Show revenue publicly", on the company page (`/dashboard/<company>`), the owner only (`POST /api/company/<id>/revenue-public`, same origin, signed in). Not an admin, a member or the AI: no MCP tool or field sets it; `companyOverview` says when it is on, with the link.
- Off by default. Before it goes on the owner reads what it does (a confirm with `revenueConfirmText`); the request must say `agreed: true`.
- D1 `revenue_public` (migration 0190): `on_at`, `on_by`, the text agreed, `off_at`, `off_by`, `snapshot_at`. In the company's activity (`company.revenuePublic`).
- Shown only while `on_at` is set and `on_by` is still the company's owner: a handover turns it off.
- Off: every view reads the row first, so the page, JSON and badge are gone at once (a browser may keep its copy up to 60 s). The company object's numbers are deleted.

## The numbers

Computed in the company's Durable Object (its EU or default region): at once when the switch goes on, then daily in the 07:00 UTC cron (`refreshPublicRevenue`). Views read that snapshot, never Stripe. The edge keeps a copy for an hour, under a key that changes each time the switch goes on.

Read as the platform (`STRIPE_CONNECT_LIVE_KEY`, live mode only) from the company's live account, plus its own payments on the founder's shared account (stripe-owner.ts `sharedChargesOf`: tagged `openpolsia_company`, or placed by an event):

| What | How |
|---|---|
| Currency | the account's `default_currency` (`GET /v1/accounts/<id>`) |
| Revenue per month | charges created in the month that went through (`paid`, live), `amount_captured − amount_refunded − lost disputes`, valued at the charge's balance transaction when it settled in the default currency (Stripe's own conversion). Another settlement currency: not counted (`notCounted.otherCurrency`) |
| Paying customers | distinct customers (Stripe customer, else billing email, else the payment) with something kept that month |
| MRR | active subscriptions in the default currency: unit amount × quantity per month (day, week, year scaled), minus discounts still running (percent, or amount in that currency). Tiered or metered prices are left out |
| Months | this month (so far) and the 11 before, UTC |

Why charges and not balance transactions: a refund or lost dispute belongs to the month of its sale, so a month says what was sold then and kept, and a single list gives each payment's app and customer. Each charge's own balance transaction still gives the default-currency value. Stripe's "lost" disputes only. One still open isn't subtracted until it is lost.

Limits: 5,000 payments a year per account (50 pages); more fails the snapshot and keeps the old one.

## Privacy

Totals only. No payment, customer, email, name or id is in the output; the account is named by the first 16 hex of the sha256 of its id.

- A month with fewer than 5 paying customers: each amount is a range (`under €100`, `€100–€500`, `€500–€1,000`, `over €1,000`, in the currency's whole units) and the count is "fewer than 5".
- The split per app: when any part of a month has fewer than 5, every part of that month is a range, so an exact total minus exact parts can't reveal one customer.
- MRR with fewer than 5 subscribers: a range.

## Per app

The platform sets `metadata.firmkit_app = <app>` where it makes or forwards the Stripe call for an app, and only there:

- **stripe-proxy.ts**: every create made with an app's own key (`env.STRIPE_KEY`, holder `app:<app>:<env>`). It goes on the object and where Stripe passes metadata on: Checkout's `payment_intent_data` or `subscription_data`, a payment link's (one-time or recurring, from its prices), the payment intent itself. Any caller's own `firmkit_app`, at any depth, is taken out first (`protectAppTag`), on every account, also on updates: an app can't claim another app's sales, and nothing can move a payment.
- A subscription's payments carry no metadata. They are counted for the app named in their paid invoice's `parent.subscription_details.metadata` (the subscription's metadata when the invoice was made) or the invoice's own.
- **Other sales**: payment links and invoices the AI makes (`stripeWrite` acts for no app), anything from before this shipped, and the founder's own Stripe dashboard.
- An app can't reach Stripe around the platform for the company's account: Express accounts have no keys and the platform's keys never leave the Worker. An app that brings another Stripe account's key (a secret) charges that account, which isn't counted at all.
- **Open Access** (pay per call, another branch): its top-ups are direct charges on the connected account made by the platform; they should set `metadata[firmkit_app]` (and `payment_intent_data[metadata][firmkit_app]` for a Checkout) to the app's name.

## The statement and its signature

```json
{
  "type": "https://firmkit.ai/attest/revenue/v1",
  "company": "<slug>",
  "period": { "from": "2026-01", "to": "2026-12" },
  "currency": "eur",
  "months": [{ "month": "2026-11", "revenue": { "exact": true, "amount": 71600, "text": "€716.00" }, "customers": 8,
               "apps": [{ "app": "shop", "revenue": { "exact": false, "min": 50000, "max": 100000, "text": "€500–€1,000" } }],
               "other": { "exact": false, "min": 10000, "max": 50000, "text": "€100–€500" } }],
  "mrr": { "revenue": { "exact": true, "amount": 13333, "text": "€133.33" }, "subscriptions": 5 },
  "counted": "...", "privacy": "...", "notCounted": { "otherCurrency": 0 },
  "computedAt": "2026-12-21T07:00:00.000Z",
  "source": "stripe connected account 1a2b3c4d5e6f7a8b"
}
```

Amounts are in the currency's smallest unit, like Stripe's. Signed with Ed25519 through the `RevenueSigner` interface (payments/revenue.ts). The key and helper come with Verified Source (#867: `ATTEST_KEY`, `/.well-known/firmkit-attest`, app-source.ts). Until `revenueSigner` is wired to them, nothing is signed and the JSON says `signed: false`. Once wired, the envelope is `{alg, keyId, key, payload, signature}` as #867's.

## How to check

- `https://<site>/revenue/<slug>.json`: `statement`, and `envelope` when `signed` is true.
- Decode `envelope.payload` (base64) and verify `envelope.signature` (Ed25519, base64) over exactly those bytes with the key whose `kid` is `envelope.keyId` at `envelope.key`.
- Whoever knows the account id (the founder: their Stripe dashboard) can check `source`: the first 16 hex of `sha256(acct_…)`.

## Pages

- `/revenue/<slug>`: months, MRR, per app, "How this is verified", the site's footer. `.json` and `.svg` (a badge: MRR, else the last whole month). On both brand sites, no script.
- Not in the sitemap or llms.txt: there is no public list of companies yet (a separate opt-in later).
