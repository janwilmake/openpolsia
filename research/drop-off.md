# Drop-off: where founders stop

8 December 2026. Goal: 10 weekly active founders (WAF) two weeks running by 31 Dec. Where do founders stop between sign-up and a paid, selling company, and what do we change?

## The data

- Read-only queries on production D1, 8 Dec around 08:15 UTC.
- Real founders only: no eval users, no agent-trial placeholders, none of our own accounts.
- Aggregates only. No founder, company or email is named here.
- Limits:
  - OpenPolsia went MCP-only on 6 Dec. The MCP tables (`mcp_grant`, `mcp_call`, `mcp_session`) start then: 2.5 days.
  - Per-company events (`usage_event`, `funnel_event` beyond trials) start on 29 Nov.
  - Before that, only the stored state: users, companies, trials, Stripe accounts, domains, subscriptions.
  - `signup_source` has 5 rows, so a split by source isn't possible yet.
  - `mcp_call` stores `ok`, not the error text: failed calls are read from their arguments.

## 1. The whole base (22 Mar to 8 Dec)

| Step | Founders | Of sign-ups | Of the step before |
|---|---|---|---|
| Signed up | 1,500 | 100% | |
| Has a company | 978 | 65% | 65% |
| Website live, ever | 297 | 20% | 30% |
| Trial started | 91 | 6% | |
| Stripe account started (test or live) | 7 | 0.5% | |
| Live Stripe started | 5 | 0.3% | |
| Live payments on (can charge) | 1 | 0.07% | 20% |
| First real charge | 0 | 0% | 0% |
| Own domain | 0 | 0% | |
| Paid plan now | 6 (+6 past due) | 0.4% | |
| Connected over MCP since the move | 1 | 0.1% of those with a company | |

Times:
- Sign-up to company: 928 of 978 within an hour (the old dashboard made it at sign-up).
- Trial: 86 of 91 started on the day they signed up. 80 of 91 were cancelled.
- Website live: 278 of the 297 went live in one batch on 30 Nov (the move of old sites to the app platform). 21 more went live from 1 to 6 Dec, all before the move to MCP.

The numbers in `/admin/metrics` include our own and deleted companies:

| Item | All | Real founders | Ours | Deleted companies (tests, evals) |
|---|---|---|---|---|
| Stripe accounts | 27 | 7 (2 test, 5 live) | 3 | 17 |
| Live, able to charge | 2 | 1 | 1 | 0 |
| Custom domains | 8 (6 active) | 0 | 8 | 0 |
| Active paid subscriptions | 8 | 6 | 2 | |

## 2. Since the move to MCP (6 to 8 Dec)

| Step | Founders | Of the step before | Median time |
|---|---|---|---|
| Signed in on the web | 11 | | |
| Connected an AI (OAuth) | 4 (3 new, 1 from before the move) | 36% | |
| First tool call | 2 | 50% | 1 to 3 min after connecting |
| Company made or changed (a doing call) | 1 | 50% | 3 min |
| Website deployed (preview) | 1 | 100% | 4 min after the first call |
| Website live | 0 | 0% | |
| Came back another day | 1 | | next morning |
| Payments, domain, paid plan | 0 | | |

By client: Claude 3 (1 call in all), Pally 1 (88 calls). No ChatGPT connection yet.

The one active founder: 9 deploys of the website and 9 tests over two sessions, 0 `promoteApp`. The page never went live. Their client read no skill. Our own Poke test did the same: 3 deploys, 0 live.

WAF this week: 1 real founder.

## 3. Failing tools (6 to 8 Dec, all 1,181 calls, ours and evals included)

| Tool | Calls | Failed | Cause, from the arguments |
|---|---|---|---|
| deployApp | 68 | 8 | `app` instead of `name` (2), folder `apps/site/.` (fixed 7 Dec, #239), upload not done yet, trial limits |
| phone | 13 | 7 | our own phone setup |
| readFile | 223 | 5 | agent trial probes |
| testAppWrite | 66 | 4 | a recipe in development |
| stripeWrite | 12 | 4 | paying test invoices in evals |
| queryAppDb | 26 | 4 | `app` instead of `name` (2), two others |
| createCompany | 6 | 3 | `description`, `idea`, then nothing, before `text` (one client, 3 tries in 10 s) |
| deleteApp | 9 | 3 | ours |
| whoami | 63 | 3 | a company slug that wasn't the founder's |

Every client recovered within 1 to 4 tries. Tool errors cost seconds, not founders. The founders who stopped stopped on a success: a preview that worked, a whoami that answered.

## The leaks

### 1. The old base didn't move (biggest)

- 978 founders have a company. Since the move, 1 connected an AI. It made no call.
- 586 "Connect <company> to your AI" emails went out: 294 on 7 Dec, 292 on 8 Dec (an hour before these queries). Connections with `?ref=email`: 0. One founder connected 21 minutes after the first batch, with a guide page's ref, not `email`.
- The 6 paying and 6 past-due founders: none connected. They pay for a company they can't reach without setup.
- The email asks them to "add this connector address in your AI". That is a settings task, not one click.

### 2. Connected, then silence

- 2 of 4 connections made no call, or only `whoami`. In Claude a new connector waits for the founder to type.
- The welcome email (#248, 7 Dec) covers new founders without a company. It skips founders who already have one: the one old founder who connected got nothing.

### 3. Preview, never live

- 9 deploys, 0 live, for the only active founder. 3 deploys, 0 live, in our own Poke test.
- Clients that don't read skills (Pally, Claude in the chat) never see start-my-business's "promoteApp at once". `deployApp` says "nothing is live yet" since 7 Dec; `whoami` at the start of the next session said only "The website isn't live yet".

### 4. Payments stop at Stripe's form

- 5 founders started live payments. 4 stopped inside Stripe's form (details never submitted, `requirements.past_due`). 1 can charge.
- `stripeStatus` called that state "verifying with Stripe", which reads as "wait". The founder's move was to finish the form.
- No real founder has made a test charge or a live charge.

### 5. No reason to come back

- 0 of 594 companies ever sent a weekly update (`weekly_review.updates`).
- The start-my-business "Done" step named two skills. It didn't ask the founder anything.
- A weekly review routine is a doing call every week (`sendWeeklyUpdate`), so each founder with one counts toward WAF.

Own domain is 0 for real founders too, but it comes after payments: not a leak to fix first.

## Fixes in this PR

| Leak | Fix | Where |
|---|---|---|
| 3 | `whoami`: a website with a preview and nothing live says so, with the next step: show the founder the preview, `promoteApp` "site" with their OK (stage `previewOnly`; also in the server instructions' "Now:") | `mcp-stage.ts`, `tools/company.ts` |
| 3 | start-my-business step 2: don't stop at a preview | skill |
| 4 | `stripeStatus` live mode "not finished": Stripe's form was never completed; `setupPayments` opens it again where it was left off. "Stripe is checking" only once the details are in | `stripe-tools.ts` |
| 4 | launch: after the test payment, real payments in the same session; "not finished" means `setupPayments` again, every session until done | skill |
| 3, 4 | weekly-review and its routine prompt: set-up left half done (preview only, payments not finished) counts as "waiting for you" | skills |
| 5 | start-my-business "Done": every session ends with what is live, one next step with "Shall I do it now?", and the weekly review offered as one yes (or a line to paste next time) | skill |
| tools | `createCompany`: the error names the argument with an example | `mcp-account.ts` |

Checks: `check:mcp`, `check:stripe`, `check:weekly-review`, `check:funnel` and the typecheck pass. Eval `skill-weekly-review` ran ($0.51): the review put "put the website live" first; its old `getAnalytics` check fails on a company with no live site (no visitors to read), unchanged here.

## Ideas for later

Need Jan (email texts, his time) or more data:

1. **The 12 paying and past-due founders: a personal email from Jan** with a 20-minute call (/call) and one line to paste into Claude. The warmest pool for 10 WAF by 31 Dec.
2. **The connect email**: lead with the first message to paste after connecting ("How is <company> doing, and what do I do this week?"), the "Add to Claude" page as the only link, and the old site's address so they know it still works. Measure with `?ref=email`.
3. **The welcome email for founders who have a company**: same trigger (connected, no call in an hour), with that line instead of "Start a company".
4. **Store the error text of failed calls** (first 200 characters) in `mcp_call`, and the top errors per tool in `/admin/metrics`.
5. **One name for the app argument**: `screenshotPage` takes `app`; `deployApp`, `testApp` and `queryAppDb` take `name`. 4 of the failures above passed `app`.
6. **WAF from routines**: say whether a week with only a routine's calls counts. If not, show "founder-driven WAF" beside it.
7. **The weekly-review eval**: make its `getAnalytics` check depend on a live site.
8. **Redo this in two weeks**, when the MCP tables cover the first cohort's week 2.
