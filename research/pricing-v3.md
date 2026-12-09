# Pricing v3: free companies, usage at cost + 10%, a card as the abuse gate

Jan's decision of 8 Dec 2026. It replaces the $20/company/month switch of [#221](https://github.com/janwilmake/openpolsia/pull/221) (merged, inert, never announced). The 10% sales fee and its flat-fee machinery from #221 stay.

## The model

1. **Companies are free and unlimited** for everyone: site, worker apps, own domain, team, handover. No monthly plan, no plan slots, no trial, no paywalls.
2. **Usage** (hosting, AI, email from apps, calls) is paid from the account's usage wallet at cost + 10%. Every account gets a small **free allowance** each month: `FREE_ALLOWANCE_USD` (`src/platform/pricing.ts`, $2). It is shared by all the account's companies.
3. **The abuse gate** replaces the subscription. It is called **auto-charge ready**: a saved card with auto-recharge on (`wallet.payment_method_id` set and `wallet.auto_on = 1`). It is needed for what costs us money or puts shared reputation at risk: worker apps (code, databases, crons, payments in apps), more apps/repos/storage than the free limits, phone, email above the free daily limit, email on an own domain, ads. Without it: the static website and its sign-up form, one static app, an own domain on the website.
4. **Our revenue**: 10% of each sale (min €0.30, Stripe's fees included, as in #221); cost + 10% on usage and resold services (phone, meetings, ads); domains at Cloudflare's price + 10% (one price per TLD per year; already live since #325, not behind this flag: domains bought before 8 Dec renew at + $3). Under v3 a renewal is paid from the owner's wallet (below).
5. **Builder share**: whoever built a company and handed it over gets 50% of *our* revenue from it (sales fee + usage/resold markup, never the pass-through cost) for 12 months from the handover, credited to their usage wallet monthly.
6. **Existing subscribers** (about 8 active subscriptions; Jan approved 8 Dec): the subscription is cancelled at the end of the current paid period (no new charge), plus an early-builder wallet credit of 2 months of their fee. An admin route with a dry run; not run.
7. **Auto-charge** (Jan, 8 Dec): with auto-charge ready, the founder's agent buys without a checkout link: "buy example.com" is bought on the saved card; a phone number from the wallet, which recharges the saved card off-session. Guardrails in one place (`src/capabilities/payments/agent-spend.ts`):
   - the **monthly spending limit** (default $100; everything the account spends in a month: the wallet's spend plus what the agent bought on the card) and a **per-purchase limit** (default $50). The agent can propose a new value for either (`setWalletCap`); lowering is at once, raising is a confirm link the founder opens signed in and clicks (the same link as the wallet cap today), or the founder's own form on `/billing`. An agent call alone never raises a limit. The monthly limit also sets auto-recharge's monthly maximum (one number for the founder).
   - above a limit, or when the card can't be charged off-session (3D Secure, declined), the agent gets the purchase page or a top-up link instead, and the answer says why in plain words.
   - a receipt email for every agent purchase, from the brand's sender.
   - turning auto-recharge on (which makes the account auto-charge ready) is the founder's click too: the agent's `autoRecharge on` gives a confirm link under v3; the founder's own `/billing` form turns it on at once.
   - whoami `autoCharge` shows whether it is ready, the card, both limits and this month's spend; onboarding (start-my-business, launch, the billing page) asks the founder once, early, to add a card and turn on auto-recharge.

8. **The billing lifecycle** (Jan, approved 8 Dec; `src/capabilities/payments/billing-cycle.ts`):
   - **Payer = the company's owner.** A builder's companies all bill to their one wallet. `/billing` shows this month's cost per company and last month's statement; a monthly statement email (cost per company, builder share earned, net) goes from the 2nd. At a handover the new owner pays from then on: when the company uses paid things (`pricing.ts` `USES_PAID_SQL`: a phone number, ads, a domain bought here, a mail domain, apps with code that ran in the last two months), the accept page asks them for a card with auto-recharge first (the transfer link and #322's owner invite alike); until they accept, the builder pays.
   - **The card is asked once**, at the first paid thing (paywall answers, whoami `autoCharge.next`, the start-my-business and launch skills, `/billing`), with auto-recharge (default: below $5, add $20; the founder changes it).
   - **Notices**: the first paid thing (the paywall answer, in the chat); the monthly statement; at 80% of the monthly limit an email and a whoami note with the link to raise it; a declined card or failed recharge an email at once, a whoami flag and the payment link (`/billing`).
   - **Running out**: a failed recharge no longer turns auto-recharge off. 7 days of grace: everything runs and the wallet may go below zero up to last month's spend, at most $50 (`drawHold`'s overdraft). A daily email with the payment link. Ads stop at once. After the grace, AI, outgoing calls and texts and bulk sending pause; the website, sign-ups, inbound email and calls and customers' Stripe payments keep running. Nothing is deleted; a payment clears it and everything resumes. Domain renewals (Jan, 8 Dec): no card per domain. 35 days before expiry the renewal is taken from the company owner's usage wallet (`walletRenewal`: ledger kind `domain`, one ref per expiry), recharged once from their card when short, within the per-purchase and monthly limits (above one: an email, and the owner pays with one click on the domain page, from the wallet, or by card on Stripe's page). Short or over a limit: one email, tried again daily; with 33 days left auto-renew goes off (`renewalFailed`), as before: we never pay Cloudflare for a renewal the wallet didn't cover, and the wallet never goes below zero for it. Imported and handed-over domains the same. The "Add a card for renewals" prompt is gone under v3. A domain that leaves before Cloudflare renewed it gets the renewal back in the wallet.
   - **Monthly spending limit reached**: ads stop at the limit; other usage may go to the limit + 10%, then pauses in the same order. A confirm link (or `/billing`) raises it.

## Flags

Jan, 8 Dec: what only gives more is live for everyone at once; what charges existing customers differently waits for the combined notice.

| Var | What it starts |
|---|---|
| (v3 itself) | Live since 8 Dec, always on (the `PRICING_V3_FROM` flag was removed on 9 Dec). No plan slots, no trial or subscribe offers, own domain and mail domain without a plan, the card gate instead of the subscription for worker apps and crons (every company whose owner's subscription or trial ran at go-live is grandfathered: `v3_grandfather`, migration 0094), up to 500 apps a company (`MAX_APPS_PAID`, as Cloudflare's Workers per account, an abuse cap; was 10 on the plan), the shared allowance for accounts with a card and auto-recharge (and grandfathered companies after their subscription ends), auto-charge purchases within the limits, the builder share, renewals from the wallet for domains without a usable card of the owner's, the v3 texts (/pricing, MCP). |
| `PRICING_V3_BILLING_FROM` | The notice's date (never before 8 Dec). Usage at cost + 10% (from its first full month), the shared allowance for every account without a subscription (instead of the free plan's included amount per company), the lifecycle (grace with overdraft, pauses at the monthly limit + 10%, notices and statements), renewals from the wallet for every domain (a card per domain until then), the subscribers' route (refused before it), the new /terms. |
| `USAGE_MARKUP_FROM` | (#221) cost + 10% above the included amount. Starts with the earlier of it and `PRICING_V3_BILLING_FROM`'s first full month. |
| `FEE_FLAT_FROM` | (#221) the flat 10% fee. Unchanged; set it on the notice's date. |

Existing subscribers keep everything they pay for until their subscription ends: tier "paid", their plan's included usage, their active companies. The card gate only decides for accounts without an active subscription.

## Every code path, and what it becomes (v3 on)

Central helpers in `src/platform/pricing.ts`: `autoChargeReady(db, userId)`, `ownerGate(env, ownerId)` (subscribed or ready), `FREE_ALLOWANCE_USD`, `BUILDER_SHARE_BPS`, `BUILDER_SHARE_MONTHS`.

| Path | Today | v3 |
|---|---|---|
| `plan.ts` `getPlan`, `isInactive`, `activateCompany`, `syncActiveCompanies`, `planActive`, `NEW_COMPANY_ACTIVE_SQL` | slots per subscription | `isInactive` is false for everyone (`isInactiveNow`); `activateCompany` answers "every company is active"; the webhook no longer pauses companies when a subscription shrinks or ends. Slot SQL left as it is (only read by the old paths). |
| `company-do.ts` `isTrialOrPaid` (the tier), `cronsAllowed` | subscription active (and company active for crons) | subscription active, or the owner's auto-charge ready; crons the same (no slot). |
| `apps.ts` tier checks (server code, database, crons, more apps, storage), `app-serve.ts` worker apps paused on free | tier | unchanged code: the tier now means "card gate passed". |
| `paywall.ts` `PAYWALL_WHY`, `paywallHint`, `expandPaywall`, `planOffer`, trial links | "needs the Company plan", trial/subscribe offer | `expandPaywall` rewrites the refusal to the card gate (`PAYWALL_WHY_V3`) and the hint to `card` (how: topUpLink saveCard, then autoRecharge on); no trial, no price. `own_domain` no longer refuses. |
| `domain-routes.ts`, `domains.ts` `ELIGIBLE_SQL`, `domain-wildcard.ts`, `sweepDomains`, release on `customer.subscription.deleted` | subscription + active company | own domain for every company (`eligibleSql(v3)`); never released for "not subscribed". |
| `mail-domain-routes.ts`, `mail-domain.ts` `ELIGIBLE_SQL`, release on subscription end | subscription + active | card gate (shared reputation, Resend's domain count); not released when a subscription ends while the card gate holds. |
| `domain-sales.ts` `eligibility` | subscription + active | any company (the purchase is paid on its own); plus `buyDomainForAgent` (auto-charge). |
| `phone.ts` enable, `phone-tools.ts` | subscription + active | card gate; a number bought by the agent goes through agent-spend (limits, recharge on shortfall, receipt). |
| `ads.ts` | subscription + active | card gate. The ad balance stays on the BV's own Stripe account: not paid from the usage wallet (open question). |
| `mcp-dashboard.ts` `planGate` (setupDomain, setupMailDomain) | subscription + active | own domain free; mail domain card gate. |
| `mcp-account.ts` `createCompany` (`newCompanyPlan`), `listCompanies`, `switchCompany`, `activateCompany`, `billing`, `/billing` page | plan, slots, trial | no inactive marks; `activateCompany` says there are no slots; `billing` subscribe/companies refuse with the card route, portal stays (invoices); `/billing` shows the card, auto-recharge and both limits, `?start=trial|subscribe` lead there. |
| `tools/company.ts` whoami `plan`, `trial`, `planSettings`, `appBudget` | plan/trial | `plan: "free"` (companies are free), no `trial`; `autoCharge` (ready, card, limits, spent) and `allowance` (USD, left). |
| `mcp.ts` server instructions (account and Plans paragraphs) | plan, trial, paywall | v3 paragraphs: free companies, the card gate, auto-charge and its limits. |
| `members.ts` `transferPlan`, `completeTransfer` | a paid company moves only into a free slot | no slot needed (one optional argument; the other agent's one-step owner invite is left alone). |
| `usage.ts` included amount, `markupOf`, `usageMarkupStart` | $1 free / $10–$50 paid per company | the account's allowance pool (`allowance_month`, drawn by companies in small chunks like wallet holds) is each company's included amount; markup above it. |
| `wallet.ts` `CompanyWallet.book` | skips a month without an included amount | books also when the included amount is 0 (allowance used up). |
| `wallet.ts` `walletView` | included per paid company | the allowance, used and left. |
| `wallet-tools.ts` `setWalletCap` | a company's monthly wallet cap | also `purchaseLimit` and `monthlyLimit` (agent purchases): lower at once, raise by confirm link. |
| Builder share | – | trigger on `company.user_id` change stores the builder (`company_builder`); a monthly cron credits 50% of our revenue from the company in the window. |
| `/admin/api/billing/v3-subscribers` | – | dry run lists each subscription, its period end and the credit; `apply` cancels at period end and credits (refused while `PRICING_V3_BILLING_FROM` is unset). Not run. |
| `plan-move.ts` (#221 move to $20) | – | not needed any more; left in place, never run. |
| `domain-sales.ts` `runDomainRenewals`, `startRenewal`, `regView`, `domain-manage.ts` auto-renew on, the handover email | the domain's own saved card, "Add a card for renewals" | the owner's wallet (`walletRenewal`), no card prompt; auto-renew on needs no card. |
| `checkDomain` with `buy: true` (v3 only in the schema) | – | `agentBuyDomain`: the owner's saved card off-session within the limits; above them or refused: Stripe's page with the reason. Receipt on charge (also when Stripe confirms later). |
| `wallet-stripe.ts` `rechargeFailed`, `rechargeNow`, `settlePayment` | a failure turns auto-recharge off | auto-recharge stays on, `recharge_failed_at` set (the grace), no retries until paid, a payment clears it. |
| `wallet.ts` `drawHold` | available = balance − holds | + the grace's overdraft (v3 only). |
| `ads.ts` `checkCampaign` | – | paused ("billing") on a declined card or the monthly limit reached. |
| `newsletter-tools.ts` `sendToList` | – | refused while paused (after the grace, or past the limit + 10%). |
| daily cron | – | `creditBuilderShares` (from the 5th), then `billingNotices` (declined card daily, 80%, the limit, the statement). |

Not changed: the agent trial (`mcp-trial.ts`, `trial-rules.ts`: a pre-sign-in free company, not the plan's trial), the fee machinery (`fee.ts`, `fee-tiers.ts`, `stripe-fee-rebates.ts`).

## Texts

Switched by the flag (inert while unset):
- `/pricing`, `/terms` §10, `/docs`, capability pages: `<!--if:v3-->…<!--/if-->` and `<!--if:plan-->…<!--/if-->` blocks (`price-pages.ts`), next to #221's fee blocks.
- MCP: the server instructions, whoami, paywall hints, `activateCompany`/`billing`/`createCompany` texts, the capability refusals listed above.

Changed in the switch's deploy commit (static files the flag can't switch; a stacked PR, not merged before the switch):
- README (line 7: "free, or US$50 per company per month"), POSITIONING, `research/store-kit.md` and `research/submissions.md` store blurbs.
- Skills that mention the plan, the trial or a paywall: start-my-business (SKILL.md, signup-form, for-someone-else, customer-login, brand-kit), grow (SKILL.md, short-links, customers, survey, waitlist, list), launch (shop, downloads), bookkeeping, add-booking, add-meetings, add-support, add-phone, client-work (SKILL.md, cms, review). "The trial or the Company plan" becomes "a card with auto-recharge (whoami autoCharge)".

## Builder share in detail

- Who: the owner before the first change of `company.user_id` (a D1 trigger, so every handover path counts, the transfer link and the one-step owner invite alike). Not an agent-trial claim (placeholder users on `trial.invalid`). Only when the builder isn't the owner now.
- Window: `[handover, handover + 12 months)`, and never before 8 Dec 2026, 11:00 UTC (`PRICING_V3_START`).
- Our revenue from the company in the window: application fees on its live charges less fee refunds, less Stripe's processing fee we pay out of them (not stored per payment: estimated at Stripe's standard card price, 2.9% + 30, `STRIPE_COST`, an upper bound for most cards) and less the month's bracket refunds (converted to USD at the ECB rate of the day of crediting, `ads-fx.ts`); the usage markup (cost + 10% part, per month, pro rata for a month only partly in the window); the phone markup (10/110 of phone charges); ad fees (`ad_invoice.fee_micros`); domain margin (price − Cloudflare's cost) of registrations paid in the window and not refunded. Never pass-through cost.
- 50% (`BUILDER_SHARE_BPS`) credited to the builder's wallet on the 5th of each month for the month before (after the monthly fee check), ledger kind `builder_share`, ref `builder:<company>:<month>`: once per company and month.

## Open questions for Jan

- **Builder share to oneself**: a founder can hand a company to a second account of their own and get 50% of our revenue from it back for 12 months. Nothing ties builder and new owner to different people. Options: no share when both accounts use the same card (Stripe card fingerprint) or Stripe customer, a cap per month, or a manual review of the first credit per builder. Until decided the share is credited as built.

- **Ads from the wallet**: the ad balance is on the BV's Stripe account and the terms say usage credit doesn't pay for ads. Auto-charge for ads needs a card saved on the BV's account (or waits for the move to the BV). Not built.
- **Registration agreement for agent purchases**: the agent buys a domain with the founder's saved details; the agreement is recorded as accepted by the agent on the founder's behalf (`agreed_ip = "agent"`). OK, or must the founder tick it once when turning on auto-charge?
- **A funded wallet without auto-recharge**: it doesn't pass the gate (only card + auto-recharge does). Keep, or let a positive balance pass too?
- **Default monthly spending limit**: $100 for everything an account spends in a month (it also caps auto-recharge's month). A builder with many companies will hit it; OK as a default?
- **"I pay for this one"** (the builder keeps paying for a handed-over company): not built. It needs a payer per company in every place that bills the owner today (wallet holds, phone, gate, allowance). A stacked follow-up; until then the owner always pays.
- **Outgoing calls and texts pause**: apps call Twilio directly with their key, so there is no platform switch for outbound only. After the grace the existing phone rule applies (a number's month that the wallet can't pay suspends the phone account, inbound too). An outbound-only pause needs Twilio dialing permissions per subaccount: follow-up.
- **AI after the grace, or past the limit + 10%**: apps' usage (AI included) stops through the wallet: a paused account draws no new hold (`CompanyWallet.draw`), and after the grace the wallet below zero is frozen; the apps stop at what they hold, as with an empty wallet today (the budget stop page). The static site is served as today. The monthly spend is booked once a day, so the + 10% can be passed by up to a day's use.
- **VAT on agent purchases**: while `STRIPE_TAX` is on, the agent doesn't buy a domain off-session (the total would lack VAT); the founder pays on the page.
- **Notice emails**: the declined-card, 80%, limit and statement emails are sent by the daily cron from the brand's noreply sender (`usage_email` daily cap). The first-paid-thing notice is the paywall answer in the chat, not an email.
- **Allowance size**: $2 a month per account, shared by all companies. A no-card account's static sites stop at it too (as the $1 per free company does today).
