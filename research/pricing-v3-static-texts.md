# Pricing v3: static texts for the switch day

The texts the flag can't switch ([pricing-v3.md](pricing-v3.md), "Texts"). Changed with the 8 Dec switch (the `PRICING_V3_FROM` flag itself was removed on 9 Dec). Per file: the sentence now, and the new one. Only the quoted part changes; the rest of the line stays.

The general rule for skills: "the trial or the Company plan" becomes "a saved card with auto-recharge (whoami autoCharge; the tool's paywall answer says how)". Domains bought here: Cloudflare's price + 10%.

## README.md

- Line 7. Now: "[Pricing](https://openpolsia.com/pricing): free, or US$50 per company per month. A fee on sales by monthly revenue: 20% of the first €100, 10% up to €1,000, 7.5% up to €10,000 and 5% above."
  New: "[Pricing](https://openpolsia.com/pricing): companies are free; usage above US$2 a month at cost + 10%, from a prepaid wallet. A fee on sales: 10% of each payment, at least €0.30, Stripe's fees included."
- Line 64. Now: "`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PRICE_COMPANY` (the paid plan)."
  New: "`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (the wallet and payments; `STRIPE_PRICE_COMPANY` only while old subscriptions run)."

## POSITIONING.md

- Line 23. Now: "The revenue share (20%) and every price are public, and the share is calculated in code you can read."
  New: "The fee on sales (10%), the markup on usage (10%) and every price are public, and both are calculated in code you can read."

## research/store-kit.md

- Line 58. Now: "Free to start: a website, one static app and a company email address. The Company plan ($50 per company per month, 3-day trial) adds apps with code and a database, your own domain and payments."
  New: "Companies are free: a website, one static app, your own domain and a company email address. A saved card with auto-recharge adds apps with code and a database, payments and a phone number; usage above $2 a month is paid at cost + 10%."
- Line 86. Now: "**Pricing:** Free plan. Company plan US$50 per company per month, 3-day trial. A fee on sales: 20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above (Stripe fees included)."
  New: "**Pricing:** Companies are free. Usage above US$2 a month at cost + 10%, from a prepaid wallet with a saved card. A fee on sales: 10% of each payment, at least €0.30 (Stripe fees included)."
- Line 160 (Grok testing notes). Now: "the free plan works"
  New: "no card needed"

## research/submissions.md

- Line 128: the same blurb as store-kit.md line 58; the same new text.
- Line 168. Now: "Nothing else for the Free plan (a website, one static app, a company email address). Apps with code, an own domain and payments need the Company plan (US$50 per company per month, 3-day trial), which Claude can open a checkout link for."
  New: "Nothing else to start (a website, one static app, an own domain, a company email address). Apps with code and payments need a saved card with auto-recharge, which Claude gives a link for; usage above US$2 a month is paid at cost + 10%."
- Lines 22, 234, 258 (ChatGPT review notes): history of the review; leave. Line 234's "(plans: https://<brand>/pricing)" is the tool's text, changed in code.

## skills/start-my-business

- SKILL.md line 43. Now: "It saves sign-ups on every plan, the free one included; no index.js needed."
  New: "It saves sign-ups without a card too; no index.js needed."
- SKILL.md line 48. Now: "On the free plan (`whoami` plan), in this same session: name the next step this business needs anyway (taking payments or pre-orders, its own domain, an app with data) and offer the 3-day trial for it in two lines with `whoami` trial.link (one trial per founder: when `whoami` trial says it was used, offer the Company plan with its subscribe link and price). A tool that answers with paywall has the same link: offer it then."
  New: "Without auto-charge (`whoami` autoCharge.ready false), in this same session: name the next step this business needs anyway (taking payments or pre-orders, an app with data) and ask once for a card with auto-recharge for it, in two lines: `topUpLink` with saveCard: true, then `autoRecharge` on: true. A tool that answers with paywall says the same: offer it then."
- SKILL.md lines 56-58, the section "During the trial": delete it (no trial). If a day-1 list is wanted, keep its steps under step 8: "their own domain on the website, a Stripe test payment, a first real sign-up".
- SKILL.md line 72. Now: "(worker apps, Company plan)"
  New: "(worker apps: a saved card with auto-recharge)"
- SKILL.md line 77. Now: "The founder's own domain comes later, only when they ask (Company plan):"
  New: "The founder's own domain comes later, only when they ask (free for the website; email on it needs a saved card):"
- signup-form.md line 13. Now: "A company keeps up to 500 live sign-ups on the free plan (50 a day), 5,000 on the Company plan (500 a day)"
  New: "A company keeps up to 500 live sign-ups without a card (50 a day), 5,000 with one (500 a day)"
- signup-form.md line 19. Now: "## With the Company plan: the app's own database"
  New: "## With a saved card: the app's own database"
- for-someone-else.md line 9. Now: "Skip the trial offer of step 2 unless the maker wants payments or a domain now: then in the other person's name (below)."
  New: "Skip the card question of step 8 unless the maker wants payments or a domain now: then in the other person's name (below)."
- for-someone-else.md line 26. Now: "3. The plan: on the maker's free plan the company moves at once (the free plan's limits). On the maker's Company plan it moves only into a free slot of the new owner's own Company plan (the link sends them to billing first; until then it keeps running on the maker's plan)."
  New: "3. Who pays: the new owner from the handover. If the company uses paid things (a worker app, phone, ads, a domain), the accept page asks them for a card with auto-recharge; until they accept, the maker pays. The maker can keep paying for it instead ("I pay for this one"); the new owner sees that. The maker gets 50% of our revenue from the company for 12 months (builder share)."
- customer-login.md line 12. Now: "A worker app (index.js; the Company plan)."
  New: "A worker app (index.js; a saved card with auto-recharge)."
- customer-login.md line 78. Now: "(250 on the Company plan)"
  New: "(250 with a saved card)"
- brand-kit.md line 11. Now: "Worker app: the trial or the Company plan (`deployApp`'s paywall answer says how)."
  New: "Worker app: a saved card with auto-recharge (whoami autoCharge; `deployApp`'s paywall answer says how)."
- ai-in-apps.md line 104. Now: "(200,000 neurons, about $2.20, on the Company plan)"
  New: "(200,000 neurons, about $2.20, with a saved card)"

## skills/grow

- SKILL.md line 43. Now: "worker apps need the trial or the Company plan."
  New: "worker apps need a saved card with auto-recharge (whoami autoCharge; the tool's paywall answer says how)."
- short-links.md line 10, customers.md line 11, waitlist.md line 11, survey.md line 12. Now: "Worker app: the trial or the Company plan (`deployApp`'s paywall answer says how)."
  New: "Worker app: a saved card with auto-recharge (whoami autoCharge; `deployApp`'s paywall answer says how)."
- list.md line 41. Now: "Limits: paid companies 5,000 a day (2,500 in the first week), free 100 (50)"
  New: "Limits: with a saved card 5,000 a day (2,500 in the first week), without one 100 (50)"

## skills/launch

- shop.md line 12. Now: "Worker app: the trial or the Company plan (`deployApp`'s paywall answer says how)."
  New: "Worker app: a saved card with auto-recharge (whoami autoCharge; `deployApp`'s paywall answer says how)."
- downloads.md line 15. Now: "(a worker app: the trial or a subscription)"
  New: "(a worker app: a saved card with auto-recharge)"
- legal.md line 21. Now: "On the Company plan it stores the request like the start-my-business skill's sign-up form; on the free plan a mailto: link"
  New: "With a saved card it stores the request like the start-my-business skill's sign-up form; without one a mailto: link"

## skills/bookkeeping

- SKILL.md line 16. Now: "Worker app: the trial or the Company plan (`deployApp`'s paywall answer says how)."
  New: "Worker app: a saved card with auto-recharge (whoami autoCharge; `deployApp`'s paywall answer says how)."

## skills/add-booking

- SKILL.md line 14. Now: "Worker apps need the Company plan (`whoami` shows the plan). On the free plan, offer the 3-day trial (or, once the founder's trial is used, the plan) with the link `deployApp` answers with (paywall); until then, a mailto: link to the company address is the booking button."
  New: "Worker apps need a saved card with auto-recharge (whoami autoCharge). Without it, ask once for it as `deployApp`'s paywall answer says; until then, a mailto: link to the company address is the booking button."

## skills/add-meetings

- SKILL.md line 15. Now: "Worker apps need the Company plan (`whoami` shows the plan). On the free plan, offer the 3-day trial (or, once the founder's trial is used, the plan) with the link `deployApp` answers with (paywall)."
  New: "Worker apps need a saved card with auto-recharge (whoami autoCharge). Without it, ask once for it as `deployApp`'s paywall answer says."

## skills/add-support

- SKILL.md line 17. Now: "Worker app: the trial or the Company plan (`whoami` shows the plan; `deployApp` answers with the link when it's needed)."
  New: "Worker app: a saved card with auto-recharge (whoami autoCharge; `deployApp`'s paywall answer says how)."

## skills/add-phone

- SKILL.md line 15. Now: "Phone needs the Company plan and credit in the usage wallet (`wallet`; `topUpLink` when it is low)."
  New: "Phone needs a saved card with auto-recharge (whoami autoCharge; the tool's paywall answer says how). With it, a number is bought from the wallet, within the founder's per-purchase and monthly limits."

## skills/client-work

- SKILL.md line 21. Now: "The code recipes are worker apps: they need the trial or the Company plan (a tool's paywall answer says how to get it)."
  New: "The code recipes are worker apps: they need a saved card with auto-recharge (whoami autoCharge; the tool's paywall answer says how)."
- cms.md line 5. Now: "The site becomes a worker app (the trial or the Company plan)."
  New: "The site becomes a worker app (a saved card with auto-recharge)."
- review.md line 7. Now: "Needs a worker app (the trial or the Company plan)."
  New: "Needs a worker app (a saved card with auto-recharge)."

## Not changed

- skills/launch legal.md lines 40 and 106, payments.md, SKILL.md, client-work/portal.md: the founder's own customers' subscriptions and trials, not ours.
- skills/run-ads: ads are paid from the ad balance; it names no plan.
