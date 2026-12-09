# Capabilities to 100%

Research of 8 December 2026. 100% means built **and** shown to work for founders in production. Sources: the code, the check sets (`scripts/check.mjs`), the skill evals (`scripts/evals/`), TODO.md, `research/`, and read-only queries on production D1 today. Ads has its own section in [TODO.md](../TODO.md#ads-top-priority-live-on-google-microsoft-snapchat-meta-tiktok-by-31-dec); phone, team and routines are being tested and fixed by another agent right now, and founder drop-off is a separate analysis.

## What "verified" can mean today

- **mcp_call** starts on 6 Dec: 1,181 calls in 2 days. 53% come from the eval runner, 23% from our own Claude Code; the founder activity table shows 3 people in those 2 days. So almost no capability has been used end to end by an outside founder yet.
- **Checks**: 53 check sets run the real Workers code in Node with fakes, but only by hand. No GitHub Action runs them on a PR.
- **Evals**: 21 scenarios run Claude Code as the founder on the live platform (#287: 7/7). Skills without one: add-meetings, add-phone, answer-email, run-ads, setup-routines.
- **Failures can't be read later**: mcp_call keeps `ok`, but no error text.

So "verified" below means: our own company (Firmkit) or an eval did it in production. "Founders" means real use by outside founders.

## Table

| # | Capability | Built | Verified | Evidence (prod, 8 Dec) | Missing to 100% |
|---|---|---|---|---|---|
| 1 | Website + apps (hosting, DB, crons, preview/live, rollback) | 95% | Partly | 299 founders had a site live; Dec: 363 companies served requests, 33 ran apps with data; 39 apps at 33 companies; deployApp 60/68 ok, queryAppDb 22/26, deleteApp 6/9; rollbackApp, restoreAppDb (D1) and a 45 s cron (by hand and scheduled) passed in prod 9 Dec | Tool errors that name the fix; Google sign-in on a live app; CI for checks; apps.ts split |
| 2 | Files, docs, repos (git) | 90% | Yes | readFile/writeFile/listFiles 98–99% ok at 25–28 companies (mostly evals); upload 27/29; repo flow (create, commit, clone, push, restore) passed in prod 9 Dec | Push from the founder's own git (Later) |
| 3 | Payments (Stripe Connect, fee, live-money approvals) | 90% | Test yes, live barely | 27 accounts (21 test, 6 live); live: 2 can charge, 4 stuck at onboarding since 1–5 Dec; 4 charges ever (3 live, $4.99, 1 company); 0 live-money approval links ever; 0 monthly fee rows; stripeWrite 8/12 | Live approval end to end; reminder for unfinished onboarding; first monthly fee check (Jan); VAT for founders' sales; agency flow live |
| 4 | Plan, trial, wallet, billing | 90% | Partly | 92 trials started; subscriptions: 8 active, 6 past_due, 79 cancelled; 1 wallet; no founder top-up ever (ledger: 4 adjustments, 8 ad tests, 1 phone); pricing switch #221 inert | Pricing switch (Jan); why 6 of 14 are past due; a real top-up and auto-recharge; day-1 trial emails |
| 5 | Own domain (connect + buy) | 90% / 80% | Connect yes, buy no | 8 custom domains, 6 active: 2 founder websites, 4 test subdomains; 2 test subdomains stuck at SSL since 6 Dec; 3 domains bought, all in the Registrar sandbox (2 failed before #223/#228) | One real purchase (Jan); the SSL stuck case; auth code is manual |
| 6 | Email (inbox, sending, app email, newsletter, weekly review) | 85% | Partly | 1 sending domain (verified, not receiving); 0 mail routes; app email: 627 sent, 4 bounced, metered at 1 company; sendToList: 0 calls; weekly review: 594 companies, 0 updates ever, 600 reminders on 7–8 Dec | Mail per brand #144; receiving on an own domain; one real weekly update; Resend plan limits; newsletter sequences |
| 7 | Ads | see TODO | Paused tests passed on 4 networks | ad_campaign 0 | [Ads section](../TODO.md#ads-top-priority-live-on-google-microsoft-snapchat-meta-tiktok-by-31-dec) |
| 8 | Social posts | 85% | Barely | 7 networks live, 5 in review; social_account 2 (LinkedIn, TikTok) at 1 company; listPosts 2 calls | One approved post per live network; X images; LinkedIn Pages, TikTok, Meta, YouTube, Pinterest, Reddit approvals |
| 9 | Meetings | 90% | Partly | 2 meetings, 2 recordings, 14 participant minutes in Dec, 1 company (ours); checks meet + meetings | Host + waiting room in a real browser; an eval for add-meetings; booking → room |
| 10 | Analytics | 90% | Partly | Counts for 363 companies' apps in Dec (31k requests); getAnalytics 3/3; check analytics | Numbers checked against an independent count; Search Console and rank tracking (Later) |
| 11 | Recipes / skills | 90% | Evals yes, founders no | 13 skills, 21 eval scenarios, 11 recipe check sets; our own booking app (/call) is live; no outside founder app from a recipe seen | `--all` eval run; evals for add-meetings, answer-email, run-ads; templates in Later |
| 12 | Phone | in progress | No | phone_number 0; phone tool 5/11 | In progress: e2e test + fixes (other agent) |
| 13 | Team / members | in progress | No | company_member 0, company_invite 0 | In progress: e2e test + fixes (other agent); multiplayer 4+ (Later) |
| 14 | Routines | in progress | No | routine_trigger 0 | In progress: e2e test + fixes (other agent) |
| 15 | Account (export, delete, connections) | 95% | Partly | Self-serve since 8 Dec (#296): 0 exports, 1 deletion done by the cron; listConnections 3/3, revokeConnection 1/1 | Export and Delete clicked by a real account; phone_compliance and ads rows on company deletion; privacy and terms still say "email support" |
| 16 | Trust (/security, /dpa, /status) | 85% | Yes (pages) | #312 live; check trust | An outside check of /status.json (the page runs in the same worker); privacy page sub-processors and breach notice; DPA and /security to the BV with the move |

## Steps per capability

Owner and size (S: hours, M: a day or two, L: more).

**0. Across all capabilities**
1. Keep a short error text with each failed call in mcp_call (secrets masked, as args are), and a table of failures per tool without eval companies in /admin/metrics. (Claude, S)
2. A GitHub Action that runs every check set on each PR. (Claude, M)
3. A weekly prod smoke run on the Firmkit company: Claude Code through the MCP, one happy path per capability, as an eval scenario. (Claude, M)

**1. Website + apps**
1. Read the 8 deployApp, 4 queryAppDb and 3 deleteApp failures of 6–8 Dec and make each error say the fix: `app` sent where `name` is meant, the folder `apps/site/.`, a static site asked for a table it lacks. (Claude, S)
2. ~~In prod: deploy, preview, promote, rollbackApp, restoreAppDb, a cron that fires by itself.~~ Done 9 Dec (evidence below).
3. Sign in with Google for apps (#230): Jan checks both callback URIs on the OAuth client; then Claude signs in on a Firmkit app. (Jan S, Claude S)
4. Split `src/capabilities/hosting/apps.ts` (5,000+ lines). (Claude, M)
5. A Cloudflare Worker moved with its data: KV and R2 by `importAppData` (#333); Durable Objects through the move kit on the old worker (the npm package `firmkit-move`, `packages/firmkit-move`: an export route the object reads itself by, a write freeze, `onlyChanged` for the last changes) and the worker's own secrets handed over server to server to one-time links (`uploadSecretLink` names). Try both on one real worker in prod. (Claude, S)

Evidence, 9 Dec 2026, prod, test company `test-ovn-apps` (under Firmkit), founder MCP only. App `dbt`: worker, `openpolsia.json` `{"d1": ["DB"], "crons": [{"name": "slow", ...}]}`; the cron sleeps 9 × 5 s, then inserts a row.
- `deployApp {name: dbt, goLive}` v1 → live, `DB: D1 database`. `curl /add?label=a|b|c` → `{"version":"v1","items":[a,b,c]}`.
- `deployApp` v2 live, `curl /add?label=d` → `"version":"v2"`, 4 rows. `rollbackApp {name: dbt}` → "previous live version is back … data isn't rolled back"; `curl /` → `"version":"v1"`, rows a–d kept.
- `runAppScript {script: drop-bc.sql, className: DB}` preview (after one request: before it, "hasn't used its D1 database DB yet"), then production → `rowsChanged: 2`, `restorePoint: made before the run`. `curl /add?label=e` → a, d, e.
- `restoreAppDb {app: dbt, run}` → card; `decideCard approve` → "Put back to before scripts/drop-bc.sql ran: 1 tables, 4 rows". `curl /` and `queryAppDb className DB` → a, b, c, d (e gone, as the card says).
- `runAppCron {name: slow, env: production}` → after 30 s `running: true, run 6ae9047f`; `appLogs search "cron slow"` → ticks 0–8, "slow cron done after 45106 ms", "cron slow: ran in 45232ms (run by hand)"; the cron's row is in D1. While it runs, appLogs has none of its lines (they come with the runner's report).
- Schedule `* * * * *`, `deployApp goLive`: runs started by themselves at 21:39:00 and 21:40:00; `listApps` lastRun `{status: ok, ms: 45235, manual: false}`; a row per run. A scheduled run that went fine writes no "ran" line in appLogs (by design); listApps lastRun has it.
- Gap: `deployApp`/`listApps` say `database: false`, `databaseBytes 0` for an app with only D1 (that means class App); `listApps` objects shows `__D1 DB 20480`.

**2. Files, docs, repos**
1. ~~In prod: createRepo, commitFolder, clone with repoCloneLink on a laptop, repoHistory, restoreFromRepo, a public repo's page.~~ Done 9 Dec (evidence below).
2. The 2 upload failures of 6–8 Dec. (Claude, S)
3. Later: push from the founder's own git (TODO Later, developer workflow).

Evidence, 9 Dec 2026, same test company, founder MCP and local git.
- `createRepo {name: dbt-repo, folder: apps/dbt}`, `commitFolder` → `971ac3d`, 3 files.
- `repoCloneLink` (private) → only the repo page (Clone needs a browser; the agent never gets a token link). `setRepoPublic true`, `repoCloneLink` → `git clone https://openpolsia.com/repo/test-ovn-apps/dbt-repo.git` (no token): cloned on this Mac, `971ac3d`, index.js, openpolsia.json, scripts/drop-bc.sql.
- Changed index.js, added README.md, `git push <repoPushLink url> HEAD:main` → ok; `repoHistory` → `7318f5e` "Push from laptop", author test.
- `commitFolder` → `005a003`, `fromGit {commit: 7318f5e, written: 2}`: the push landed in the documents (README.md, index.js v3), a document changed meanwhile (openpolsia.json) kept.
- `restoreFromRepo {commit: 971ac3d}` → "2 files written, 1 removed": index.js v2, the old openpolsia.json, README.md gone; one trash entry undoes it.
- `setRepoPublic false` → `git ls-remote` "Repository not found". `deleteRepo` → trash.

**3. Payments**
1. A live-money approval end to end on Firmkit: a live stripeWrite (a $1 price or a refund), its card, the confirm link, it runs once. 0 approval links so far. (Claude, S)
2. An email when live onboarding is unfinished after 48 hours, as domains have: 4 of 6 live accounts never finished. (Claude, S)
3. The 4 stripeWrite failures (3 eval invoice payments, 1 payment intent): the recipe or the error. (Claude, S)
4. The agency flow in live mode with a second Google account. (Claude, S)
5. Early January: the first real monthly fee check for December (cron, /admin/metrics) and a test dispute lost after its month ended ([fee-refund-test.md](fee-refund-test.md)). (Claude, S)
6. VAT for founders' sales: Stripe Tax and the OSS report. (Claude, M)
7. Later: a sweep for lost disputes whose webhook never came. (Claude, S)

**4. Plan, trial, wallet, billing**
1. The pricing switch and the combined notice (TODO, Jan's list). (Jan, M)
2. Why 6 of 14 subscriptions are past due: Stripe's retries and emails on, whoami and the dashboard show it with the portal link. (Claude, S)
3. Day-1 trial emails: Jan OKs the texts (#212), then Claude builds them. (Jan S, Claude S)
4. A real wallet top-up, auto-recharge and cap on Firmkit in live mode; the refund at account deletion. (Claude, S)

**5. Own domain**
1. Domain sales live (#216, #223): remove `DOMAIN_SALES_SANDBOX`, buy one cheap real domain, check www and the bare domain go live, the registrant email, the expiry. Keep the "Firmkit AI" account free of our own zones (the registrar token edits all of them). Optional: ask Cloudflare's registrar team whether reselling is covered. (Jan, S)
2. The 2 test subdomains stuck at SSL since 6 Dec: why, and whether the 48-hour stuck email went out. (Claude, S)
3. The authorization code within 5 days is manual (an alert to the owner): self-serve if the Registrar API allows it. (Claude, S)

**6. Email**
1. Mail per brand (#144, open): rebase, review, Email Routing and Resend for firmkit.cloud, deploy. (Claude, M)
2. Receiving on an own domain end to end: MX, a mail in listMail, draftReply, sendMail (receiving is 0 today). (Claude, S)
3. Resend: set `RESEND_DOMAIN_LIMIT` to the plan's number; upgrade to Scale before announcing several domains per company (#213). (Jan, S)
4. Weekly review: 0 of 594 companies ever sent an update. Firmkit's own weekly routine sends one real update (with the routines test). (Jan S, Claude S)
5. Newsletter: one real sendToList on Firmkit; then sequences ([business-types.md](business-types.md)). (Claude, S then M)

**7. Ads**: the Ads section at the top of TODO.md.

**8. Social posts**
1. One approved post from Firmkit on each live network (LinkedIn, X, Bluesky, Threads, Mastodon, Telegram, Discord), and its numbers in listPosts. (Claude, S)
2. X images (#217): check the X app is "Read and write" (for `media.write`); one test post with an image on X, LinkedIn and Bluesky. (Jan, S)
3. LinkedIn company pages (#186): a second LinkedIn app, request the Community Management API; once granted, secrets `LINKEDIN_PAGES_CLIENT_ID`/`_SECRET` and `LINKEDIN_PAGES` = `1`. (Jan, S)
4. Waiting: TikTok posting review (then switch `TIKTOK_CLIENT_KEY`/`_SECRET` to production; confirm scheduled Direct Posts fit the audited UX); Meta app review with the insights and delete scopes of #192; LinkedIn Community Management API. YouTube, Reddit, Pinterest: TODO Later. (others)

**9. Meetings**
1. `add-meetings` in a real browser: a host, a guest in the waiting room, recording, the notes document, the follow-up draft. (Claude, S)
2. An eval scenario for add-meetings, and one for a booking that gets its room. (Claude, S)
3. Later: SIP dial-in, more than 10 people ([meetings.md](meetings.md)).

**10. Analytics**
1. One week of the Firmkit site's numbers against an independent count (Cloudflare's zone analytics or the worker's logs). (Claude, S)
2. Later: Search Console and rank tracking, Analytics Engine (TODO Later).

**11. Recipes / skills**
1. Run every eval (`node scripts/evals/run.mjs --all`; the older ones never ran) and after each recipe change. (Claude, M)
2. Eval scenarios for add-meetings, answer-email and run-ads (add-phone and setup-routines: with the phone and routines work). (Claude, M)
3. Later: templates for tickets, classes, stays, donations, courses (TODO Later).

**12. Phone**
1. In progress: e2e test + fixes.
2. Twilio on the privacy page's sub-processors (step 16.2).
3. Later: an AI receptionist ([phone.md](phone.md)).

**13. Team / members**
1. In progress: e2e test + fixes.
2. Later: multiplayer 4+ and a price per seat ([multiplayer-and-team.md](multiplayer-and-team.md)).

**14. Routines**
1. In progress: e2e test + fixes.
2. The weekly review depends on it (step 6.4).

**15. Account**
1. Export data and Delete account signed in with a spare Google account (live so far only up to the sign-in; the deletion itself ran through the cron). (Claude, S)
2. Delete `phone_compliance` and the ads rows with a company ([promises-check.md](promises-check.md)). (Claude, S)
3. The privacy and terms pages say "email support" for export and deletion: part of step 16.2. (Jan, S)

**16. Trust**
1. An outside check of `/status.json` every 15 minutes (a scheduled GitHub Action that emails the owner), since /status runs in the same worker it reports on. (Claude, S)
2. Legal text: Jan OKs the /privacy and /terms wording in [promises-check.md](promises-check.md) (Twilio, RealtimeKit and Turnstile as sub-processors, breach notice, sessions, cookies, mail limits, self-serve export and deletion); Claude puts it live with the notice. (Jan S, Claude S)
3. /dpa and /security name W: switch them to the BV with the move on 1 Feb 2027 ([move-to-bv.md](move-to-bv.md)). (Claude, S)

## The steps that move the most founders

1. Error text per failed call, and the top tool errors fixed (0.1, 1.1): every founder who builds deploys; deployApp fails 12%. (Claude)
2. Domain sales live (5.1): an own domain is a trial first-day step; 2 of 299 live founder sites have one. (Jan)
3. Getting paid: the unfinished-onboarding email and a live approval end to end (3.2, 3.1): 4 of 6 live accounts are stuck. (Claude)
4. Past-due subscriptions (4.2): 6 of 14 paying founders. (Claude)
5. One real weekly update (6.4): 594 companies get reminders, none has sent one. (Jan, with the routines work)
