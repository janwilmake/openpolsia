# Open Access: pay per call for worker apps

21 Dec 2026. Agents and people use a company's app without an account: free calls per kind of caller each day, then prepaid credit. Jan's stripeflare, built into the platform: no setup in the app, counting outside the app (it can't fake its counts), keys kept as hashes.

## Config

`apps/<app>/openpolsia.json` (or firmkit.json), worker apps only (`app-open-config.ts`):

```json
{ "open": { "free": { "ip": 5, "email": 10, "google": 50, "microsoft": 50, "firmkit": 100 }, "price": 1 } }
```

`free` is per caller per UTC day. `"free": 20` means `{"ip": 20}`. `price` is in cents of the company's Stripe currency; 0 means free calls only (then a 429). `maxPrice` (optional, default `price`) is the most the app's X-Price may set one call to; it is in the 402 (`max_price`) and on the buy page.

## One call

```
visitor ─► edge (app-edge.ts answer) ─► openCall (app-open-gate.ts)
              │  key (Bearer fk_… or cookie) ──► AppOpen o_<name>    take: free, else maxPrice held from the balance
              │  caller token (firmkit)      ──► AppOpen o_<hmac>    (402 + allowed: one agent top-up, once more)
              │  nothing                     ──► AppOpen ip-<0..15>  takeIp: today's count per hashed IP
              │  OPTIONS + Origin + ACRM      ──► answered at the edge, uncounted, the app not run (echoes origin/method/headers, max-age 600, no credentials)
              ▼
            the app (CALLER_HEADER → getCaller) ─► settle (X-Price, 5xx, a throw) ─► Firmkit-Free-Left / Firmkit-Balance
```

- One object call per call, only for apps with `open`. A second one (settle) when the price differs from what was held, X-Price was sent, the answer was a 5xx (which costs nothing) or the app threw (the hold goes back, source `failed`, the error goes on). Static assets are never counted. The front cache is off for these apps.
- **Names:** an object is `o_` + 24 characters: an HMAC of the company and what was proven (a sign-in's per-company id, a calling company), or random for a key bought without signing in. Keys are `fk_<name>.<secret>`. The kind is stored in the object, never read from the name. The id the app sees (getCaller) is another HMAC (`u_…`, per app incarnation); the overview shows that one too. Stripe's metadata carries object names only.
- **Tier:** the highest proof: Google, Microsoft, email, a Firmkit company, or `key` (bought without signing in: 0 free calls). Paying never gives a sign-in's tier.
- **Firmkit proof:** the caller token (below), from two places. AppGateway signs one for a live app's outbound request to our own hosts, only when that request carries `Firmkit-Pay: <that host>` (the app's code asks, for that host: a redirect to another host gets none; the header never leaves, also not to Google Places, and an app's own `Firmkit-Caller` is dropped). Never by default: an app calling another doesn't spend its company's free calls or top-ups unless it says so. useApp (/mcp/latest) signs one for each call to another company's app, with "open only": that app's gate refuses it (403, `Firmkit-Refused`) without `open` on that environment and never counts it as an IP (401 without a token that checks). Its own company's apps it calls in-process as the founder, as callApp does.
- **X-Price:** the app's own price for a paid call (at most 10000), removed before the caller sees it. A free call ignores it.
- **Held, then settled:** a paid call holds `maxPrice` when it starts, or what is left when that is less (at least the price: the last of the credit buys a last call), and settle keeps what it cost, never more than it held. Buying starts at about €5, or one call's `maxPrice` when that is more. A call never takes the balance below zero; only a refund or a dispute of credit already spent does. While below zero, no agent top-up is tried.
- **Headers:** no `X-Balance`/`X-PaymentLink`. The 402 body carries the buy link; `Firmkit-*` headers can't be confused with an app's own. X-Price is honoured, so a stripeflare app's pricing still works.

## The caller token

`Firmkit-Caller`: a JWT (`app-open-token.ts`), signed with Ed25519 by the Worker secret `OPEN_ID_SIGNING_KEY` (a private JWK; a JWK Set during a rotation: the first key signs, every key is published).

```
header  {"alg":"EdDSA","typ":"JWT","kid":"fk-<16 hex>"}
payload {"iss":"https://firmkit.ai","sub":"fc_<22>","aud":"<host>","htm":"GET","htp":"/path","iat":…,"exp":iat+60,"jti":"<22>","fkc":"<sealed>"}
```

- `sub`: the calling company, one opaque id per (company, target app): an HMAC, so two apps can't match their callers. Never an email or a name.
- `htp` is the path only: the token covers neither the query nor the body (a token taken in flight could be sent with another query or body, once, within its minute). `aud` is the host asked for (lowercase).
- `fkc`: the calling company and app, sealed (AES-GCM, a key from BETTER_AUTH_SECRET) for the gate only; apps ignore it. The gate checks `sub` against it.
- The gate takes each `jti` once (the caller's AppOpen object, `once_ids`, kept a minute past its exp for clock skew): a replay, also by the app it reached, is refused (401). The app gets the token after the gate took it, never before. An app without `open` never gets one (the edge drops it), so it can't keep unused tokens and spend them after turning `open` on.
- Keys: `GET /.well-known/jwks.json` on firmkit.ai and openpolsia.com (`max-age=300`, CORS `*`; 503 without the secret). Rotate: put `{"keys":[new, old]}`, then drop the old one after a day.
- Without the secret: no token (Firmkit-Pay calls go as an IP), useApp says it isn't available for other companies' apps; nothing else changes. The old HMAC `x-openpolsia-from` is gone (no release accepts it: AppGateway and the gate are one Worker version).

Tokens are made only for hosts on Firmkit (an app's address, a company's own domain): never for a request that leaves the platform. An app here may check the one it gets so:

```js
const [h, p, s] = token.split(".");
const head = JSON.parse(atob(h.replace(/-/g, "+").replace(/_/g, "/")));
const body = JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/")));
const { keys } = await (await fetch("https://firmkit.ai/.well-known/jwks.json")).json(); // cache it
const jwk = keys.find((k) => k.kid === head.kid);
const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
const sig = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const ok = head.alg === "EdDSA" && await crypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode(h + "." + p))
  && body.iss === "https://firmkit.ai" && body.aud === url.hostname && body.htm === request.method && body.htp === url.pathname
  && body.exp > Date.now() / 1000;
// then: body.jti seen before? refuse. body.sub is the caller.
```

## Storage

`AppOpen` (binding `APP_OPEN`, migration v6). The name is `company:app:env:__open:<incarnation>/<name>`, the AppHost naming, in the company's jurisdiction (`inRegion`). The incarnation is the app's creation time, so an app made again under the same name never reaches the old balances.

| Table | What | Kept |
|---|---|---|
| who | name, kind, alias, balance and its currency (set by the first top-up; another currency is refused), today's free count | always |
| keys | SHA-256 of each key (at most 20) | always |
| calls | one row per paid call: time, method and path, held, cents, version, source (config, header, failed); written in the same transaction as the hold | 90 days, then deleted by the alarm |
| days | free, paid and cents per day (counted as calls happen, so the rollup only deletes rows) | 400 days |
| topups | Stripe PaymentIntent, cents, refunded and disputed totals, auto | always |
| disputes | Stripe dispute id, whether its funds are withdrawn | always |
| sessions | the Checkout Session /buy made this identity for (its key is shown once) | always |
| ips, limits (ip-N objects only) | HMAC(IP or IPv6 /64, daily key): today's free calls, and the pages' per-IP limits (keys, email links, payment pages) | 24 h (alarm) |

IP hashes are pseudonyms, not anonymous: with our secret every IPv4 address can be tried. So they live only in the IP counters, at most 24 hours; D1 holds no IP-derived key (the email links' per-app count has none). D1's `open_object` lists each object's name per company, app, environment and incarnation, for a delete.

A card object `c_<hmac(company, fingerprint)>` names the first identity bought without signing in that paid with that card. A later such identity, with no balance, paid with the same card gets an alias to it: login by payment (not when the credit there is in another currency than this payment: then the new identity keeps it). An alias points only at a final identity (never itself, never a loop, never one with a balance), and is followed at most 4 deep. Calls, credit, refunds and disputes follow it.

`/.firmkit/buy` uses a key's identity only when its object confirms the key; otherwise it makes a new random one and records the Checkout Session in it. `/.firmkit/buy/done` shows a key only for that identity and that session, once: the key is made first and stored with the session's mark in one step, so a failed page can be loaded again. An identity pointed to never gets an alias of its own.

## Money

- **Checkout** (`/.firmkit/buy`): a direct charge on the company's live account. That is its own connected account, or the founder's own account (stripe-owner.ts `sharedRoute`, `beginSharing`, `openpolsia_company` tag). The minimum is €5, or about €5 in the currency (FEE_MIN's ratios). The webhook and the return page both credit, once per PaymentIntent.
- **Our fee:** the Platform pricing rule's, as on every other payment on those accounts. No `application_fee_amount` is set; the proxy strips one for the same reason: one rule, company rates included, the fee checks and refund fee returns as they are.
- **Refunds:** the founder refunds with stripeWrite. `charge.refunded` sets the refunded total (idempotent, also before the credit), on the identity the payment's metadata names or where its alias points.
- **Disputes:** land on the selling company's account (it is the merchant of record), also for agents' top-ups. `charge.dispute.funds_withdrawn` takes the credit like a refund, at most what is left of that top-up after refunds and other disputes; `funds_reinstated` gives back what it took, once each per dispute; a reinstatement that arrives before its withdrawal is remembered, and the withdrawal then takes nothing.
- **Agents' top-ups:**
  - One mandate per payer, a person (`agent_mandate`, migration 0203; agent-mandate.ts), never a switch per company (Jan, 24 Dec 2026; the old `open_autopay` from 0189 is unused and dropped after the store freeze). It covers every company that person pays for (payer-of.ts `payerOf`): a team member's useApp spends the company payer's mandate and its monthly most; the caller identity and the credit at the seller stay per company. Default most €20 a month, across all those companies (`open_autopay_charge.payer_user_id`).
  - Asked at the card moment: an unticked box on our page just before Stripe Checkout (/billing's top-up and monthly top-up, /pay/<company>): "Let the AI of every company I pay for buy from other apps on <brand> with my saved card, up to €20 a month in all. …". Ticked, the Checkout carries the text, the page and the click's time in its metadata; the verified webhook stores the mandate once the card is saved (settlePayment, syncMonthly), with that card and customer, and only when nothing newer is on record (a turn-off after the click wins). Never pre-ticked, never implied by the terms.
  - Or at the first 402: useApp's answer has `payment.agentsBuying.link` (`/account/agents-buying?via=app`): signed in as the payer it goes to the card on /account (`#agents-buying`). When the caller isn't the payer, the answer says the payer must allow it and gives them the link. Then the AI calls again.
  - /account's card (account-pages.ts `agentsBuyingCard`): the same line, whose amount follows a slider (€20 to €1,000 a month), Allow, Turn off, and this month's spend per company. What is posted is always the amount the line says. On, letting the slider go saves it (op `change`: only while the mandate is on for the current saved card, so a card saved since never gets one without Allow). Turning it off is at once: the top-up's claim reads the mandate in its own statement.
  - No top-up without a mandate that is on and covers the payer's current saved card (another card: the 402's link asks again); never at a seller tied to the calling company (TIED_SQL: someone who owns, admins or pays for the seller is the payer or in the calling company, any role; checked again in the claim's own statement), which gets the normal 402 and its buy link; production only. A ticked box on a monthly top-up whose Checkout takes a card other than the wallet's (one is saved already) isn't carried: the way back to /billing says so and links the page. These top-ups don't count toward the wallet's monthly spending limit: they are payments to the seller, not wallet usage.
  - What happens: the payer's wallet card (platform customer) is cloned to the seller's account, then an off-session PaymentIntent is confirmed there. There is never a transfer, transfer_data or on_behalf_of. The payer gets the seller's Stripe receipt. Disputes land on the seller's account.
  - Each top-up is about €5, never more: an app whose one call may cost more (`maxPrice`) is never paid this way (the agent gets the 402, a person decides). The payer's card is copied to the seller's account, which sees its brand, last 4 digits, expiry and billing name, and the payer's email gets Stripe's receipt. Each is within the payer's month's most, claimed in one statement (in about-EUR; a refused payment that reached Stripe counts, as it may still be paid). One is in flight per caller at a time; after a refusal, that seller is not tried again for the payer for a day. It has one idempotency key (`fkap_<uuid>:pm` / `:pi`). SCA, a decline or the cap means the normal 402; a payment left needing the cardholder is cancelled. No answer from Stripe while charging: the row is `unknown`, with its idempotency key, and counts toward the cap until the webhook finds it. One top-up per call at most, never while the balance is below zero or in another currency.
  - The webhook (`payment_intent.succeeded`) credits an agent's top-up only when its `open_autopay_charge` row (`fk_charge`) exists, and marks it succeeded.
  - Logged: a line in the payer company's log (the first one names the seller), and a row in `open_autopay_charge`.
- **Orders** (a thing with its own exact price: a shirt, a booking). Not a top-up: no mandate, not in the monthly most, one yes each.
  - Quote: the app answers a call with 402, `X-Order-Price: <cents>` (the seller's Stripe currency; `orderBounds`: about €0.50 to €100, scaled per currency from openMinimum: 50 to 10000 in EUR, 60 to 12000 in USD; no code for a currency we can't charge) and `{"order": "<what, one line>"}`. It costs the caller nothing. The gate passes the price on as `Firmkit-Order-Price`, only to a company's call; useApp shows `order` (price, currency, what: marked as the app's words).
  - The yes: confirm-in-chat.ts gives a code when the switch is on and the person asked is the calling company's payer, owns or runs it, has a saved wallet card, and the seller takes live payments in that currency and isn't tied to the caller. Its words are ours first (the exact price, the card, the host and slug, all that is sent), then the seller's name and text, quoted, cut and marked as not checked. A body is at most 4,000 characters and always shown as a JSON string, with its media type (only a plain one); hidden, control or unassigned characters and xn-- addresses get no code, with the reason. A seller whose name, slug, app or domain reads as one of our brands, Wilmake or Stripe (cards.ts `readsAs`) gets none either, unless it is our own company (`OUR_COMPANY_ID`). Someone who agreed to an older line at the switch (`confirm_in_chat.agreed`) gets one line on how to add orders instead of a code. There is no link: no code, no order. At most 10 a day and about €250 a day per person; an email for each.
  - The run: the same useApp call with `ctx.mcp.order` (never from arguments), sealed in the caller token (`o` in `fkc`), so a visitor or the seller can't make one. The gate (`openOrder`) takes the token once, charges the card for the exact price (`openPayOrder`: payer, card, currency, seller and TIED_SQL checked again; the order id is the row's and Stripe's idempotency key), holds it from the caller's credit, and runs the app with `Firmkit-Order` and `Firmkit-Order-Price`.
  - The end (`Firmkit-Order-State`): `placed` (2xx); `refunded` (any other answer, also a 5xx); `kept` (that refund failed: the money is credit there); `pending` (Stripe took the refund, but hasn't paid it yet); `unsure` (the app threw or took over 25 seconds: it may be placed; its money stays held, never credit); `bank`, `declined`, `refused` (nothing charged); `stripe` (no clear answer: the app isn't asked, and a charge that went through after all is refunded, never credited). A failure of ours after the charge and before the app is asked is refunded. An answer without a state is `unsure`; only `refused`, `bank` and `declined` say nothing was charged. The day's amount is given back only then and after a refund. The app's own reply goes to the AI alone (`appAnswer`, marked), never into the email, the audit list or mcp_call.
  - What is known is on the row (`open_autopay_charge`, status and reason): `succeeded` without a reason: paid, the app never asked; `asked`: it may be placed; `placed`; `refund`: a refund failed; `person`: people were told, its money held, until the payment is refunded in Stripe or its metadata there says `order` = `placed` (or `refunded`: paid back another way; it counts for every paid order, but not while a refund is still pending), by the seller or us (the admins get a mail of each one settled that way); `bounced`: the app didn't place it and its refund failed, so `placed` doesn't count; `failed`: over. `openOrdersTick` (the 15-minute cron) looks at `fkor_` rows over 5 minutes old that aren't finished: it asks Stripe about `pending` and `unknown` (15 minutes before "not found" counts), refunds what was never asked, retries failed refunds with a new key each hour, and tells the buyer, the seller and the admins about the rest, again every week until it ends. An end is mailed before the row says it, so a mail provider that is down only delays it. One that can't end by itself: an admin closes it (`POST /admin/api/orders/close`). No row is too old for it, and an app or a company with one can't be deleted (`openOrdersLeft`). The webhook only marks an order as paid, or as one to refund; the job refunds and tells the buyer. `refund.failed` (after Stripe took it) goes to a person, not to another try, unless Stripe's own list says another refund went through.
  - A return later: the seller refunds with stripeWrite. The object remembers a placed order's payment (`orders`), so its refund or dispute takes no credit: the caller never ends up owing there.
  - Its `open_autopay_charge` row has who ordered (`payer_user_id`: where the emails go); COUNTS_SQL keeps it out of the mandate's month. The claim allows one order at a time per buyer and seller, and one a minute.
  - The first call, for the price, already gives the seller the whole request: useApp's answers (`personalData`), the question, the skill and the terms say so.
  - Nothing can be ordered before the terms with orders are in force and published (`order-terms.ts` `ordersOpen`, in the quote and before the charge), and only by who turned the switch on since and accepted that version (or a later one: `confirmAgreed`). The switch records the version /terms serves, also before it is published, so the order of deploy and publish doesn't matter.
- **Metadata on every top-up** (session and PaymentIntent): `openpolsia_company`, `firmkit_app` (the app's name: revenue per app), `fk_*` (object names, the incarnation; never a person).

## Deleting

An app with callers' unused credit (or a company with such apps) can't be deleted: deleteApp and deleteCompany (also from the dashboard, which hands the AI the same call) answer how much, for how many callers, and the refunds to make with stripeWrite (`POST /v1/refunds {payment_intent, amount}`), after taking `open` out (no new credit meanwhile). A refund Stripe accepted counts, also when it fails later; one Stripe refuses: we clear that credit once the founder paid the caller back (below).

### When it blocks an account

Deleting an account is blocked too while one of its companies has callers' credit or an order that isn't settled (`deletionPlan`). Someone who asked us to delete their account has made a deletion request under the GDPR (art. 17): it must be done, or answered with the reason, within one month of the day they asked (art. 12(3)). So a blocked one may not just wait: note the day, and work through this at once.

1. The delete page, or their AI's `deleteAccount`, names each company and what is open, with the payments.
2. The normal way: they take `open` out of the app and refund each caller with `stripeWrite`; each refund clears its credit by itself. Orders: refund it, or set the payment's `order` metadata. Then they delete again.
3. Stripe refuses, or their Stripe account is gone: they pay the caller back another way and tell us. Check that it happened, then per payment `scripts/opadmin.sh post /admin/api/orders/close '{"id":"pi_...","as":"refunded","reason":"..."}'`. For an order: its `fkor_...` id, as `placed`, `refunded` or `free`. A `warning` in the answer means Stripe couldn't confirm it. No money moves; it is in `admin_audit`, with the reason (no names or addresses in it).
4. They can't or won't pay a caller back: don't write `refunded`, it isn't true. The owner decides before the month is over, and we answer the person in time. Their own data needn't wait for the money: what stays is only what the claim needs.
5. They delete again: the block is gone.

The check is cheap: D1's `open_pi` keeps each top-up's amounts as Stripe says them (received, refunded) and `open_pi_dispute` each dispute's state, so the app's credit is the sum of what is left of each top-up (never below 0 per top-up); at 0 no object is read. Otherwise only objects that were credited (`open_object.credited`) are read, page by page. More credit is written to D1 before the object, less after it, and the amounts are Stripe's absolute ones: a failed write throws, the webhook answers 500, and Stripe's next try heals it. D1 may say too much for a while, never too little.

When an incarnation is purged (deleted for good, or the old one when another app has the name now), its objects are wiped page by page, unless credit came after the check: then they stay and the company's log says so. Each object decides for itself: `wipe()` is one transaction that refuses while a balance is left and otherwise keeps only a tombstone (gone, and which payments it had credited), so a top-up that races the delete either lands before (the wipe refuses) or meets the tombstone (`credit()` answers gone). The wipe first marks the incarnation gone (`open_gone`); its `open_pi` rows stay. A top-up paid after that (a late bank payment) that no object credited is refunded at once, with its own idempotency key; one that was credited (its credit may have been spent) goes to a person, in the company's log and as an admin alert. Whether it was credited is asked of the identity itself (read only, following where it pointed, also through its tombstone), besides `open_pi.credited` and a listing as credited; a payment noted in `open_pi` but unclear goes to a person, never refunded by itself. Refunds and disputes still reach objects a stopped wipe kept, also through a wiped identity's tombstone, which passes them on to where it pointed (only a payment never noted is skipped). Each once, in `open_gone_refund`; Stripe's "already refunded" or a disputed charge counts as done. A deleted company has no such path: its `open_*` rows go with it, and a top-up event for it reaches nobody but an admin alert (stripe-connect.ts), so a person refunds it. Before migration 0189 all of it is skipped (no credit); before 0203, no agent tops up.

## Owner side

appUsage's answer has `openAccess` per app. The calls by kind and how (free, paid, refused) and the cents come from APP_VISITS (blob11, blob12, double17; read with the SQL API, which needs `APP_VISITS_ACCOUNT_ID` and `APP_VISITS_READ_TOKEN`). Agents' top-ups come from D1. Exact balances and the last calls of the top payers come from their objects. A caller's statement is `GET /.firmkit/balance` with their key.

The key cookie is stripped from requests to apps without `open` (an app that had it).
