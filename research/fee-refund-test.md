# Fee refunds: one month in Stripe test mode (7 Dec 2026)

One month of the monthly fee check (stripe-fee-rebates.ts) on real Stripe test-mode objects, with one lost dispute. Verdict: **correct, no bug found.**

## What ran

- A new test connected account, made as OpenPolsia makes one (`testAccountParams`, test values filled): `acct_1UkATVFurHL2R4LU`, company id `fee-refund-test-2026-12` (not in prod D1, so prod ignores its events).
- Four payments in EUR on 7 Dec. Test mode's Platform pricing took 20% of each (as live did before the flat fee):

| | Payment | Fee taken | What happened | Fee back at once |
|---|---|---|---|---|
| A | €50 | €10 | nothing | 0 |
| B | €80 | €16 | €30 refunded through the API path (`refund_application_fee`, marker `openpolsia_fee=stripe`, as stripe-proxy.ts does) | €6, by Stripe |
| C | €40 | €8 | card 4000000000000259, dispute, evidence `losing_evidence`: **lost** | €8, by the Connect webhook (`openpolsia_dispute`) |
| D | €1,200 | €240 | nothing | 0 |

- The real `charge.dispute.closed` event, signed and sent to `handleConnectWebhook` on a local D1 (SQLite): it recorded `stripe_dispute_lost` and refunded C's fee in the month (the in-month path).
- `rebateMonth(…, "2026-12", { nowMs: 2 Jan 2027 })`, the same function the cron and the admin route use, with prod's vars (`FEE_TIERS_FROM=2026-12`, `FEE_FLAT_FROM` empty). First a dry run, then apply, then apply again.

## Numbers (euro cents)

- Revenue: 5000 + (8000 − 3000) + (4000 − 4000 lost) + 120000 = **130000**
- Brackets: 20% × 10000 + 10% × 90000 + 7.5% × 30000 = **13250**
- Kept: 1000 + (1600 − 600) + (800 − 800) + 24000 = **26000**
- Owed: 26000 − 13250 = **12750**, refunded from D's fee (most left) with `openpolsia_rebate=2026-12`. Stripe shows it; the `stripe_fee_rebate` row says kept 13250, target 13250, rebated 12750.
- Second apply: kept 13250 = target, owed 0, nothing posted (idempotent).
- Dry runs with a flat start (same payments):
  - `FEE_FLAT_FROM` between B and C: target min(brackets 13250, 2000 + 12000) = **13250**.
  - `FEE_FLAT_FROM` before all of them: flat fees 500 + 500 + 0 + 12000 = **13000**, below the brackets, so target **13000**.
  
  Both match.

## Not tested live (needs January, or Jan)

- A dispute lost (or a refund made) **after** its month is over: the path that skips the fee return on the spot and marks the month due. Stripe's time can't be moved for charges, so this waits for a real month end. Faked Stripe covers it (scripts/stripe-test.ts, "lost disputes of a month that is over").
- The prod cron and the admin route on a real test company: the same `rebateMonth` ran here, but not the hourly cron's lease and second look in prod. The first real run is early January for December.
- Live mode: needs real payments and Jan's OK.
