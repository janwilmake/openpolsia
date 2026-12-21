# Payments through OpenPolsia

The company's Stripe account lives inside OpenPolsia. You reach Stripe's own API with `stripeRead` (GET) and `stripeWrite` (POST or DELETE): the same paths and parameters as Stripe's docs (https://docs.stripe.com/api), mode "test" or "live". Never ask the founder for a Stripe key and never store one as a secret.

## A payment link

Amounts are in the currency's smallest unit (cents): 4900 is 49.00.

One call makes the product, its price and the link, so in live mode the founder approves once, not three times:

`stripeWrite` {mode: "test", method: "POST", path: "/v1/payment_links", body: {line_items: [{quantity: 1, price_data: {unit_amount: 4900, currency: "eur", product_data: {name: "Founding member pre-order", description: "Ships in March"}}}]}}. Its url goes on the buy button. A subscription: add recurring: {interval: "month"} to price_data. Add after_completion: {type: "redirect", redirect: {url: "https://<website>/thanks"}} for a thank-you page.

A product or price sold in more than one place: make it on its own (/v1/products, /v1/prices) and use {price: "<price id>", quantity: 1} as the line item.

Checkout and payment links show iDEAL, Bancontact and other local methods by themselves next to cards, where the account has them (`stripeStatus` says why not): leave out payment_method_types. iDEAL and Bancontact show for one-time payments in euros only; a subscription takes cards and wallets. What Stripe wants on the website: for iDEAL the registration number (KvK) and two ways to reach the business; for Przelewy24 also its address, tax number, return policy, privacy policy and terms (legal.md).

Test card: 4242 4242 4242 4242, any future date, any CVC.

Test data without a browser (mode "test" only): a payment: POST /v1/payment_intents {amount, currency, payment_method: "pm_card_visa", confirm: true, automatic_payment_methods: {enabled: true, allow_redirects: "never"}}; an open invoice paid: POST /v1/invoices/<in id>/pay {paid_out_of_band: true} (a send_invoice invoice has no card to charge). For an app's checkout: `testAppWrite` with type (a test event to its preview). With type (or eventId) it sends a recent test event of that type again; when there is none, payment_intent.succeeded, charge.succeeded, customer.created and product.created are made in test mode, and checkout.session.completed, invoice.paid, customer.subscription.created/updated/deleted and charge.refunded are built from the latest real test object of that kind (a checkout from the app's own /buy, for example), signed like Stripe's. synthetic: true builds one even when a real event exists.

## A checkout in a worker app

Put "stripe": true in apps/<app>/openpolsia.json. The app gets env.STRIPE_KEY and env.STRIPE_API_HOST (test mode in the preview, live in the live app once payments are ready):

```js
const res = await fetch("https://" + env.STRIPE_API_HOST + "/v1/checkout/sessions", {
  method: "POST",
  headers: { Authorization: "Bearer " + env.STRIPE_KEY, "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ mode: "payment", "line_items[0][price]": "<price id>", "line_items[0][quantity]": "1", success_url: "https://<website>/thanks", cancel_url: "https://<website>/" })
});
const session = await res.json();
return Response.redirect(session.url, 303);
```

To get Stripe's events: {"stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed", "checkout.session.async_payment_succeeded"]}} in openpolsia.json. Deliver when payment_status isn't "unpaid": some methods are paid later, then checkout.session.async_payment_succeeded comes. Check each event's signature with env.STRIPE_WEBHOOK_SECRET (the stripe library from esm.sh: stripe.webhooks.constructEventAsync(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider())).

Test: `testApp` on the buy path (`testAppWrite` when the buy button is a POST form; a 303 to checkout.stripe.com is a working checkout), `testAppWrite` with type sends a Stripe test event to the preview's webhook, `appLogs webhooks` shows how events were delivered.

## Pay per call: "open" (agents and people without an account)

For an API or tool that agents call: a few free calls a day per kind of caller, then prepaid credit. OpenPolsia counts and charges before the app runs; the app's code stays as it is. Worker apps only. In apps/<app>/openpolsia.json:

```json
{ "open": { "free": { "ip": 5, "email": 10, "google": 50, "microsoft": 50, "firmkit": 100 }, "price": 1 } }
```

- `free`: free calls per caller per UTC day, by what the caller proved: `ip` nothing, `email` an email link, `google`/`microsoft` that sign-in, `firmkit` another OpenPolsia company's app that asks for it on that request (its `fetch` sets the header `Firmkit-Pay` to the host it calls, e.g. `Firmkit-Pay: api--acme.openpolsia.app`; the platform swaps it for a signed proof of its company, for that host only, and never sends it on; a redirect to another host gets no proof; without it the call is anonymous). A kind left out gets 0; `"free": 20` means `{"ip": 20}`.
- `price`: cents per call in the currency of the company's Stripe account (whole number). 0 or none: free calls only (then a 429 until the next day). `maxPrice` (optional): the most `X-Price` may set one call to; that much is held while the call runs (or what is left, when less: the last of the credit buys a last call). Buying credit starts at about €5, or one call's `maxPrice` when that is more.
- A free call's answer has `Firmkit-Free-Left`; a paid one `Firmkit-Balance` (cents). When neither is left: a 402 with `price`, `max_price` (when set), `currency`, `more` (what gives more free calls, and `key`: the page that gives a key) and `buy` (only with live payments). It has the shape of x402, with Stripe instead of crypto; it isn't x402.
- `/.firmkit/key`: sign in, get a key (`Authorization: Bearer fk_...`, shown once). `/.firmkit/buy`: Stripe Checkout, at least about €5, paid to the company's own Stripe account; the same card brings the same credit back. `/.firmkit/balance` with the key: the balance, each paid call and the top-ups.
- The app may answer `X-Price: <cents>` to price that call itself (removed before the caller sees it; at most `maxPrice`). A 5xx answer, or an error the app throws, costs nothing. CORS preflights (OPTIONS with `Origin` and `Access-Control-Request-Method`) are answered by the platform, never counted, without running the app: they allow the origin, method and headers asked for, for 10 minutes, without credentials. The real call is counted and carries the app's own CORS headers. Any other OPTIONS is a call like the others. The app's own `Firmkit-*` headers are dropped: only the platform's reach the caller. `getCaller(request, env)` from "./__openpolsia.js" gives `{ id, kind, paid, balance }`: the id is stable and anonymous (for `ip` new each day), e.g. for `env.OBJECTS.User.get(caller.id)`.
- Agents of another OpenPolsia company (its app's requests with `Firmkit-Pay: <the host it calls>`) whose founder turned it on (/billing, a company, "Agents buying in other apps") top up by themselves: one top-up of about €5 from that founder's saved card when their credit runs out, as a payment to this company, within their monthly most. Their card is copied to this company's Stripe account (it shows the brand, last 4 digits, expiry and billing name) and their email gets the Stripe receipt. Never when one call can cost more than about €5 (`maxPrice`): then the agent gets the 402 and a person decides. Declined, a bank check or the most reached: the normal 402. A dispute of such a top-up comes to this company's Stripe account, as for any of its payments.
- appUsage shows per app the calls by kind, free and paid, revenue, agents' top-ups and the callers with the most credit (by the id getCaller gives). A refund: stripeWrite POST /v1/refunds with the payment_intent; the refund lowers that caller's credit. Disputes come to the company's Stripe account, as for any of its payments; a lost one takes that credit too.
- While callers have unused credit, the app (and the company) can't be deleted: the answer lists the refunds to make first. Take "open" out and deploy first (no new credit then), refund, then delete. An app made again under the same name starts with no callers' credit.
- The terms (legal.md) must say whether unused credit is refunded.

## Live mode

- Real payments need the founder's one-time verification with Stripe: `setupPayments`. `stripeStatus` shows whether live is ready and what Stripe still needs.
- A founder who reuses details of another company at Stripe gets that company's support phone, email or website here too. Once live is ready, call `setupPayments branding` without input: it shows what customers see. Call it again to set what is wrong, or to clear the support email or page with "" (a phone can only be replaced: ask the founder which number to show). The founder doesn't need Stripe's dashboard for it.
- Your live reads (`stripeRead`) run at once. Every live `stripeWrite`, POST or DELETE (products, prices, payment links, refunds, coupons, anything that changes the live account) waits for the founder: the answer has a card id and a confirm link (one use, 15 minutes). Give the founder the link and say in one line what it does; they open it signed in to OpenPolsia, check the request and click Confirm, and it runs once. The payment link above, with its price in it, needs only that click; so does a plain new product or price (an amount of at least a cent, nothing given away). Other live writes need their passkey too on that page: a link on a price by its id, promotion codes, trials, automatic tax, refunds, coupons, switching a link off, any change. The answer to your call says which it is. A new passkey approves only from 24 hours after it was added (7 days if they had one removed by email). The founder wants one of those and has no passkey: give them [the page to add it](https://openpolsia.com/approvals/passkeys). The link's page says from when it works, and the request waits on https://openpolsia.com/approvals for 7 days; a new link doesn't make it faster. You can't approve it (`decideApproval` approve only gives a fresh link). Don't send the request again: `listApprovals` shows it while it waits, `listApprovals` with decided: true its result once confirmed. Never give something away without the founder's yes (discounts, coupons, promotion codes, trials, a free first period).
- Live refunds: at most 3 a day per company and about €500 a day per currency. The founder can refund more in their Stripe dashboard. The founder gets an email for every live refund, refund that failed (the customer got nothing; the email says what to do) and dispute.
- A live app's own key asks the founder's approval for refunds, cancelling, coupons, discounts, long trials and the like: the app gets a 403 "approval_required", and the founder approves that kind once for the app. You can't approve it yourself: `decideApproval` approve and `decideApproval allowAgain` only give a confirm link for the founder, who allows it in their browser with their passkey (a yes in the chat never does). `stripeStatus` lists what is allowed and refused; `decideApproval stopAllowing` takes a kind back at once.
- OpenPolsia takes its platform fee from each payment by itself (stripeStatus says what it is for this company, Stripe's fees included): never set an application fee. When a payment is refunded, the fee on the refunded part goes back by itself; a lost dispute counts like a refund.
- VAT on the founder's own sales is theirs to handle (their prices, their registrations): OpenPolsia doesn't add it for them now. Stripe Tax can be enabled on the company's own Stripe account later; don't promise automatic VAT on their sales.
- Not available: accounts, transfers, payouts, application fees, webhook endpoints (use openpolsia.json), quotes (invoices.md has the recipe).
- `stripeStatus` says live goes through the founder's own Stripe account: nothing to set up. Live mode then works exactly as above (the whole API, for you and the company's apps), on the founder's account, shared by every company only they are in: each create is marked with the company's id by itself (never set or change `metadata[openpolsia_company]`), and the company's apps get only its own events (also after it moved on: a subscription that keeps charging there). Never use it for a client's company (`setupPayments` with for). Before someone joins, the company needs its own account (`setupPayments` with own): an invite waits until Stripe verified it, then what you and its apps make goes there by itself. Its payment links on the founder's account keep selling there (paid to the founder, the sales still reach its apps): to move one, make a new one (it goes to its own account), put it on the website, and switch the old one off (POST /v1/payment_links/<id> with active false). The founder's email lists what still runs there. What was sold stays on the founder's account, and running subscriptions keep charging there (Stripe doesn't move customers or subscriptions): say so before the founder invites someone. Requests by id for those (cancel a subscription, refund a payment) still reach them while nobody else is in the company; after that, through the AI of any of the founder's companies that still uses that account (stripeWrite live), or Stripe support: the founder's Stripe dashboard there (Express) shows them but can't change them. This Stripe account may be the founder's own, shared by their other solo companies: only read and change this company's objects (`metadata[openpolsia_company]` is its id; lists show the other companies' too, so filter by it; payments and balance transactions carry `openpolsia_company` themselves, and each answer's `openpolsia-company` header names this company), and limit coupons to this company's products (`applies_to[products][]`), since promotion codes work across the whole account. Nothing stops you there: it is all the founder's, so keep to this company's yourself.

## Did a payment come in?

`stripeStatus`: recent payments read from Stripe now (also when no webhook event arrived), and the revenue. Or `stripeRead` /v1/checkout/sessions?status=complete&limit=10 (payment_link says which link).

## Setting up live payments (`setupPayments`)

- verify (country): a card in `listApprovals` that opens Stripe's verification, about 5 minutes: name, date of birth, address, phone, bank account, what they sell. Don't ask for the country first: without `country` it is where the founder signed up from (else NL). Say the answer's `say` line in the same message as the link, e.g. "Your Stripe account will be in the Netherlands (where you live or your business is registered). Say so if that's wrong." Wrong: `decideApproval` reject, then `setupPayments` with their two-letter country (it can't change once Stripe has it). A country they name that Stripe doesn't take is refused before the card; tell them in one line, with what works instead (local-orders.md). For a client (`for`), the client's country is needed: ask. The founder can also do it all on the dashboard: Get paid.
- For a client (an agency's client, a friend): `for` {email, name} of the business's owner, invited to the team first (`manageTeam invite`). The email is exactly the address of the Google account they will take the company over with (Gmail: with its dots), at a mailbox outside OpenPolsia (their personal or existing work email). Once the founder approves the card we email the client the link to Stripe's verification (30 days, a fresh Stripe link on every click); the payments are in their name from day 1, the founder never sees their details, and the company can later be handed over in one step (`manageTeam invite` with role owner) with live payments on. Without `for`, the payments are the founder's own and stay with them.
- seller (only when `stripeStatus` offers it): once per founder, make this company's verified, still unused Stripe account the founder's own, so every company only they are in takes real payments with no Stripe form. It is the name customers buy from (e.g. "Wilmake B.V.": ask) and answers with a confirm link. Never for a client's company. Its supportPhone: ask, else the one Stripe has stays, maybe another company's.
- branding: name, icon (square) and logo (wide), each an image like apps/site/images/logo.jpg (a company file, or a document from before) (PNG, JPG or GIF up to 512 KB), colours (#rrggbb), the statement descriptor on bank statements (5 to 22 characters), the support phone (with its country, like +31 20 123 4567), email and page, and the website, on Checkout, invoices and Stripe's emails.

## Reading and writing Stripe

- `stripeRead` and `stripeWrite` answer with Stripe's JSON (status and body). A live `stripeWrite` waits on its confirm link; while it waits `listApprovals` shows it, and `decideApproval` approve on it only gives a fresh link.

## Approvals

- `decideApproval approve` does what the card says with the same checks and effects as the founder's own click in the approvals view: sends the email, allows a kind of payment request for an app, opens Stripe's verification, restores a database, makes a clone link, posts a post (only under the founder's posting rule; otherwise the post's confirm link for them). text is a card's editable text (an email reply's body, a post's text, a decision's note); answer is the founder's answer to a decision. Approving can email customers, post publicly or move real money: only on the founder's clear word for that card.
- `listApprovals` shows the cards one at a time as an app where the client supports MCP apps (the founder approves, edits or rejects there), as text otherwise.
- `decideApproval stopAllowing` (kind from `stripeStatus` appApprovals) works at once; `decideApproval allowAgain` makes a card and a confirm link (one use, 15 minutes) that the founder opens signed in and clicks Allow on, with their passkey: only then does that kind go through.

## The founder's wallet (usage credit)

Apart from the company's Stripe: prepaid credit in USD, one wallet for all the founder's companies, that pays usage above the free allowance. `wallet` shows the balance and the ledger.

- `walletSettings topUp`: a Stripe Checkout link (10 to 1000 USD); the founder pays on Stripe's page and the credit arrives when Stripe confirms it. saveCard: true keeps the card for auto-recharge.
- `walletSettings monthlyTopUp` step "propose": a link; the founder confirms on Stripe's checkout to start it, or on their billing page to raise or resume it. "lower", "pause" and "stop" work at once.
- `walletSettings autoRecharge`: with the card a top-up saved. Raising monthMax gives the founder a confirm link.
- `walletSettings limits`: lowering is at once; raising gives a confirm link the founder opens signed in and clicks. You can never raise a limit yourself.
