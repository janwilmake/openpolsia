# Open Access: pay per call for worker apps

21 Dec 2026. Agents and people use a company's app without an account: free calls per kind of caller each day, then prepaid credit. Jan's stripeflare, built into the platform: no setup in the app, counting outside the app (it can't fake its counts), keys kept as hashes.

## Config

`apps/<app>/openpolsia.json` (or firmkit.json), worker apps only (`app-open-config.ts`):

```json
{ "open": { "free": { "ip": 5, "email": 10, "google": 50, "microsoft": 50, "firmkit": 100 }, "price": 1 } }
```

`free` is per caller per UTC day. `"free": 20` means `{"ip": 20}`. `price` is in cents of the company's Stripe currency; 0 means free calls only (then a 429).

## One call

```
visitor ─► edge (app-edge.ts answer) ─► openCall (app-open-gate.ts)
              │  key (Bearer fk_… or cookie) ──► AppOpen <id>        take: free, else price off the balance
              │  AppGateway proof (firmkit)  ──► AppOpen f_<hmac>    (402 + allowed: one agent top-up, once more)
              │  nothing                     ──► AppOpen ip-<0..15>  takeIp: today's count per hashed IP
              ▼
            the app (CALLER_HEADER → getCaller) ─► X-Price? settle ─► Firmkit-Free-Left / Firmkit-Balance
```

- One object call per call, only for apps with `open`. A second one only when X-Price differs or the answer was a 5xx (which costs nothing). Static assets are never counted. The front cache is off for these apps.
- **Tier:** the highest proof. A key carries the kind of its identity: `g_` Google, `m_` Microsoft, `e_` email, `k_` bought without signing in (0 free calls), `f_` a Firmkit company.
- **Firmkit proof:** AppGateway signs `x-openpolsia-from` (HMAC, bound to the host, 60 s) for a live app's outbound request to our own hosts. callApp can't prove a company to another company's app: it only calls the company's own apps, in-process.
- **X-Price:** the app's own price for a paid call (at most 10000), removed before the caller sees it. A free call ignores it.
- **Below zero:** only through X-Price on the call that went over (the work is done, as stripeflare's `allowNegativeBalance` in its middleware). The next call is refused.
- **Headers:** no `X-Balance`/`X-PaymentLink`. The 402 body carries the buy link; `Firmkit-*` headers can't be confused with an app's own. X-Price is honoured, so a stripeflare app's pricing still works.

## Storage

`AppOpen` (binding `APP_OPEN`, migration v6). The name is `company:app:env:__open:<id>`, the AppHost naming, in the company's jurisdiction (`inRegion`).

| Table | What | Kept |
|---|---|---|
| who | id, kind, alias, balance, today's free count | always |
| keys | SHA-256 of each key (at most 20) | always |
| calls | one row per paid call: time, method and path, cents, version, source (config, header, failed); written in the same transaction as the charge | 90 days, then deleted by the alarm |
| days | free, paid and cents per day (counted as calls happen, so the rollup only deletes rows) | 400 days |
| topups | Stripe PaymentIntent, cents, refunded total, auto | always |
| ips (ip-N objects only) | HMAC(IP or IPv6 /64, daily key), today's count | 24 h (alarm) |

A card object `c_<hmac(company, fingerprint)>` names the first identity that paid with that card. A later `k_` key paid with the same card gets an alias to it: login by payment.

## Money

- **Checkout** (`/.firmkit/buy`): a direct charge on the company's live account. That is its own connected account, or the founder's own account (stripe-owner.ts `sharedRoute`, `beginSharing`, `openpolsia_company` tag). The minimum is €5, or about €5 in the currency (FEE_MIN's ratios). The webhook and the return page both credit, once per PaymentIntent.
- **Our fee:** the Platform pricing rule's, as on every other payment on those accounts. No `application_fee_amount` is set; the proxy strips one for the same reason: one rule, company rates included, the fee checks and refund fee returns as they are.
- **Refunds:** the founder refunds with stripeWrite. `charge.refunded` sets the refunded total (idempotent, also before the credit).
- **Agents' top-ups:**
  - On when the owner turned it on on /billing (company view): `open_autopay` stores the cap, the consent text, the time and whose card pays (migration 0189). It is off by default.
  - What happens: the owner's wallet card (platform customer) is cloned to the seller's account, then an off-session PaymentIntent is confirmed there. There is never a transfer, transfer_data or on_behalf_of. The payer gets the seller's Stripe receipt. Disputes land on the seller's account.
  - Each top-up is about €5 (at least one call), within the month's most (in about-EUR). One is in flight per caller at a time; after a refusal, that seller is not tried again for a day. It has one idempotency key (`fkap_<uuid>:pm` / `:pi`). SCA, a decline or the cap means the normal 402.
  - Logged: a line in the payer company's log (the first one names the seller), and a row in `open_autopay_charge`.
- **Metadata on every top-up** (session and PaymentIntent): `openpolsia_company`, `firmkit_app` (the app's name: revenue per app), `fk_*`.

## Owner side

appUsage's answer has `openAccess` per app. The calls by kind and how (free, paid, refused) and the cents come from APP_VISITS (blob11, blob12, double17; read with the SQL API, which needs `APP_VISITS_ACCOUNT_ID` and `APP_VISITS_READ_TOKEN`). Agents' top-ups come from D1. Exact balances and the last calls of the top payers come from their objects. A caller's statement is `GET /.firmkit/balance` with their key.
