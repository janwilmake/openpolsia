# EU region (step 1 of 3)

21 Dec 2026. A company can live in Cloudflare's EU jurisdiction. New companies of founders in Europe (`placeForFounder` weur or eeur) are made there from `EU_REGION_FROM` (ISO time; empty: off): 2026-12-22T00:00:00Z in production. Existing companies stay until the move (step 2). The platform's D1 is in the EU since step 3 (below). Design background: research/eu-storage.md.

## What is in the EU for an EU company

| Data | How |
|---|---|
| The company's object (`COMPANY_DO`) | `COMPANY_DO.jurisdiction("eu").idFromName(id)` |
| Apps' objects (`APP_HOST`), with their facets: app databases, D1, KV, queues | `hostStub` uses `APP_HOST.jurisdiction("eu")` when the spec has `region: "eu"` |
| Cron and import runners, the video compressor (`APP_CRON`, `APP_IMPORT`, `VIDEO_PRESS`) | the same jurisdiction (transient run state) |
| The cloud computer (`COMPUTERS`, research/cloud-computer.md): its object and container | by the region of the company that calls; what it keeps is in that company's bucket (`computer/<company id>/`). Minutes don't move along when a company changes region |
| Files, apps' R2 buckets, the trash, staged uploads | R2 bucket `openpolsia-files-eu` (jurisdiction `eu`), bound as `FILES_EU` |
| Account exports (`account-exports/<hash>/`, a few days; for every account, EU company or not: an export holds its companies' data) | `FILES_EU` too (account.ts through `exportsBucket`, region-files.ts; `env.FILES` routes `account-exports/` keys to the default). One from before 24 Dec 2026 is still downloaded from the default bucket, and the prune and an account's deletion delete in both (`filesEverywhere`), until it expires (3 days) |

An EU company never gets copies near visitors (`APP_COPIES` in KV, `APP_REGION` objects: worldwide), whatever `APP_NEAR` says: its visits always go to its own object (below).

Not in the EU: the old platform D1, a backup since step 3 (Western Europe, deleted by 24 January 2027), Git repos from before their transfer ("Git repos" below), the platform's logs (below), and providers outside the EU for every company, EU ones too. Mail: sent and stored by Resend in the US (decided 24 Dec 2026: mail stays on Resend for every company). Payments: Stripe. Requests are processed wherever Cloudflare receives them. AI models and phone may process or keep data outside the EU; the company's owner can block them (below).

## Services outside the EU: they work, and the owner can block them

28 Dec 2026, Jan's decision; it turns the rule of 24 December around (there they worked only once the founder allowed them, one switch for AI, phone and Git repos). In an EU company, AI models and phone may process or keep data outside the EU. The company's owner can block them on the company's page. One switch for the two, off by default (`outside-eu.ts`). Other companies don't read it (their region comes from the list, no D1 read). Git repos aren't in it: "Git repos" below.

| Service | What goes where | Where the block refuses it |
|---|---|---|
| AI models | what a model is sent: to Workers AI (worldwide, no EU pin), or to the maker (which makers apps may use: `subprocessors.ts AI_MAKERS_FROM`, `app-ai.ts modelRefusal`) | apps' `env.AI` and the libraries (the company's hold before each call: `apps.ts aiHold`, `app-ai.ts reserveAi` only maps it to a 403 `outside_eu`; the check is not in an app's door), an AI on the phone (`phone-ai.ts room`), readFile's image descriptions (`file-read.ts`), meeting transcripts and summaries (`meet-events.ts`: skipped for good), live captions (`meet.ts captionsAllowed`; presets that have them go off at RealtimeKit, `switchOffCaptions`, and stay off until the app turns them on again). Not blocked: turning a PDF or a page into text (no model), the cloud computer's own speech to text (it runs there, in the EU), the AI app a person connects |
| Phone | calls, texts, recordings, voicemail, WhatsApp: Twilio | `enablePhone`, `buyNumber` (`phone.ts`), new paperwork (`phone-compliance.ts`), texting (`texting.ts`), WhatsApp (`whatsapp.ts`), calling from the browser (`phone-browser.ts`), the apps' phone key (`apps.ts phoneKey`), every incoming call, text and WhatsApp message (`phone-hook.ts`, unread: 503 so Twilio tries again), a phone moved in (`phone-move.ts`). A live number is suspended at Twilio (`suspendPhone` "eu": running calls ended, numbers kept, no grace) by turning the block on and by the 15-minute check (not a setup that isn't finished); lifting it resumes the phone after the checks the stop skipped (card, wallet, unpaid numbers, today's and the month's cap), else it stops for that reason, its grace from then |

- **The switch**: a card on the company page, no page of its own (`account-pages.ts outsideEuCard`, `outside-eu-switch.ts`). Everyone in the team sees the state. Only the owner turns it on, after seeing what stops in this company (its live numbers, its live apps with AI or video calls), and off again with their passkey, for that company alone. No admin: it stops calls and apps for everyone. No AI: no tool, and no code in the chat.
- **The old address** `/outside-eu/<company id>` leads to the card and changes nothing.
- **The refusal** says that the owner blocks it and gives the link to the card. A state that can't be read: "try again", never a guess.
- **Copies of the switch**: 30 s per isolate. The answer to the switch waits for `/phone/changed` to the company's object (MCP tools, apps' AI and phone key), which forgets its copy. Other isolates (the phone hook) within 30 s. A missing company id (an object that never stored it) reads as not known: refused.
- **Stored**: `company.outside_eu_blocked_at` and `outside_eu_blocked_by` (migration 0218, apply by hand before deploy; until then nobody is blocked and the switch says it isn't available), through the trash, a restore and a move. Each change in the company's activity (`company.blockOutsideEu`). 0197's columns are read by nobody and stay for a rollback.
- **Companies from before**: whatever they had stored, they are not blocked. Phones stopped only for the old rule start again by the 15-minute check. `scripts/eu-block-count.sql` counts them per state, read-only.
- **"Only use providers with a data processing agreement"** is another switch: about data processing agreements, not about where data is processed.

The founder sees it: the EU mark (`src/platform/pages/eu-mark.ts`) after an EU company's name on /dashboard, its page's header and the header of /billing?company=<slug>, to `/security#eu`; /billing's company picker says " · EU" in the option.

## Git repos

28 Dec 2026, Jan's decision: every Git repo of an EU company is in the EU, and that is the only place for it. Cloudflare Artifacts has jurisdictions since 13 August 2026 ([data localization](https://developers.cloudflare.com/artifacts/guides/data-localization/)): a namespace gets `eu` when it is made, for every repo in it, and it can never be changed. So there are two, like the two file buckets: `openpolsia-companies` (ARTIFACTS, no region) and `openpolsia-companies-eu` (ARTIFACTS_EU).

**What it covers.** Storage and Artifacts' backend are in the EU. A request to the API or the Git address (a push, a clone, our own commits) can be received at any Cloudflare data centre first; keeping that in the EU too needs Regional Services on a custom domain (Enterprise). So we never say that everything about a repo stays in the EU.

**The trap.** Artifacts makes a missing namespace by itself at its first repo, without a region, for good. `scripts/artifacts-eu.mjs` runs before every deploy and stops it unless the namespace is there and says `eu` (within a minute). An urgent release while Cloudflare's API doesn't answer: once the namespace said `eu`, its name and that day go in `PROVEN` in that script; then no answer only warns, and another region or a missing namespace still stops.

**Which one a repo is in** is in its own `artifact_name`: `<companyId>--<name>` or `eu:<companyId>--<name>` (a colon can't be in a real name). Rows, the trash, delete_retry, locks, caches and the public clone's tokens carry that name, so each reaches the right place; `repo-store.ts` is the only code that reads the two bindings. An EU company's repo is made, imported and copied only in the EU; without the binding it is refused. One from before works where it is until it is transferred, commits and pushes too: a commit holds the repo's lock, so it comes before the copy or goes to the EU after the switch; a new push link works an hour at most, and the transfer waits for it. So nobody is stopped, also when one can't move yet; nothing new starts outside the EU. The founder's yes or no to services outside the EU doesn't matter for repos.

**The transfer** (`repos.ts transferToEu`, `repo-eu.ts`, the admin API `/admin/api/repos-eu`, `scripts/opadmin.sh repos-eu`). Nothing starts by itself. `repos-eu transfer` goes through every EU company, repos in the trash and companies in the trash too, one repo per call, and can run again:

1. Under the repo's lock, and only when no push link works: a write token still active, or a push link that ended less than 15 minutes ago, and it waits. Also when Artifacts lists fewer of its tokens than it says there are. If that is all that holds it, and its last push link (`repos-eu check` says when) ended more than a day ago: `repos-eu transfer <company id> <storage name>`.
2. The original is read to the end: every ref, the default branch, and the objects counted one by one (`pack-count.ts`: also the pack's own checksum and the closing packet, so half an answer is never taken for a whole one). Empty is what its refs say, not a field.
3. Into the EU in one push, or in as many as it needs (62 MB, 50,000 objects and 5,000 refs each; `git-parts.ts`), then the copy read back and compared the same way; the original's refs once more. The same hash of a branch or a tag is the same commits. Any difference: the copy is deleted, nothing else changed.
4. In one step the repo's row (or its trash entry) points to the EU copy and the old one is noted in `repo_old_copy`. Then the old storage's clone links stop.

What waited for the lock meanwhile (a commit, a push link, a delete for good, a purge) then works on the EU copy (`onStorage`).

**What can't move**: `repos-eu check` reads every repo first, changes nothing and names each one that can't, with the reason: one commit that alone is more than a push takes, or over 200 MB or a million objects in all (two whole reads don't fit in a call's 30 seconds of CPU; more needs `limits.cpu_ms`). A ref Artifacts refuses only shows at the push. A repo whose branches were all deleted moves as an empty one: what it once had stays only in the old copy, so look at it before that is deleted.

**The check**, `repos-eu`: starts from the names in the namespace without a region itself, not from our rows. `ready` only when no repo of an EU company is left there, none is unknown and every company answered. Old copies are listed apart, and so are names of companies that are gone, and storage in the EU that no company's repo or trash has (cut off half-way, or the way back below): nothing deletes that by itself.

**Old copies** never go by themselves. `repos-eu delete-old <file>` deletes the ones in the file, on Jan's yes to that list: not before 7 days, and only after one more comparison: the old one has the refs it had at the switch (so nothing reached it later), the EU one can be read to the end, and what each branch and tag was is still in it. One exception: a founder who deletes the repo or the company for good deletes its old copy with it, first; if that fails, nothing is deleted and they can try again.

**Links.** The Artifacts address changes (another namespace in it). The repo's page and the public clone address are ours and stay the same: the proxy asks for the repo's own place. A private clone link from before the transfer stops: make a new one, then `git remote set-url origin <link>` in a clone made with it. No push link is cut off.

**Limits and costs** (Artifacts, paid plan). A repo made from 29 September 2026 holds 1 GB at most, also an EU copy; one from before 10 GB. No price for the EU found. About 10 operations per transfer, more in parts (10,000 a month free, then $0.15 per 1,000); storage $0.50 per GB a month after the first GB, double while the old copies are there.

**Release**, in this order:

1. The namespace, once, by someone with the account's Cloudflare access and Jan's yes: `cf artifacts namespaces create --namespace openpolsia-companies-eu --jurisdiction eu`; then `npx wrangler artifacts namespaces get openpolsia-companies-eu --json` says `"jurisdiction": "eu"`. Never by making a repo in it.
2. The code. From here new repos of EU companies are in the EU; older ones go on where they are until step 4, the same day. Before it: `scripts/prove-eu-repos.sh fill` with a throwaway EU company (for step 3), two hours ahead.
3. Proof with that company only: `scripts/prove-eu-repos.sh move`, then `after`, then the steps by hand at its top. It shows what no test here can: the jurisdiction, Artifacts' last push and default branch, its error for a repo that isn't there, pushes in parts, a delete and a purge during a transfer, `git fsck` and the mirrors compared.
4. `repos-eu check`; then the transfer: `repos-eu transfer`, again a day later for what waited.
5. The check: `repos-eu` says ready.
6. The texts (/security, the skill, the consent page; the DPA's as a new version).
7. After 7 days: the list of old copies to Jan, and on Jan's yes `repos-eu delete-old`. Then `transferToEu`, `repo-eu.ts` and the admin route go.

**The way back**: forward only. Stopping is not starting the next transfer. The old copies stay until step 7, whole, for repair.

- An old copy ends at its switch. Pointing a repo back to it loses every commit, push and tag made in the EU since: never do that. A repo that has to leave the EU is pushed from its EU copy.
- A version from before this one doesn't know `eu:` names. An EU repo there: its page, clones, commits and links give errors, nothing is lost. A new repo of an EU company is made outside the EU.
- The trash there is worse: it says an entry with an `eu:` name isn't this company's, so it can't be restored, and after its 7 days, or with "Delete now", the entry goes as "deleted" while the storage in the EU stays. Deleting a whole company does the same for what is in its trash. Nothing we do now changes that older code. After going forward again `repos-eu` lists that storage ("IN THE EU, NO COMPANY HAS IT"), to restore or delete by hand.

So never deploy a version from before this one once an EU repo exists.

## Routing

- **D1** `company.region` (NULL default, `'eu'`) and `company.region_moving_at` (migration 0188). Kept through the trash (the row's JSON) and restore.
- **`company-region.ts`** is the one way to a company's object: `companyDo(env, companyId)`. Per isolate:
  - the list of companies not in the default (a covering partial index). None yet: the call waits for it. Older than 30 s: used, and a new one read in the background (`waitUntil`). Older than 60 s: the call waits. A query gets 3 s; after a failed one, 5 s before the next try, the earlier list meanwhile.
  - a company not on it: its own row, read once (a new EU company isn't on another isolate's list yet). Then known here: default, or no row (for 5 s). After a row read that timed out, or two that failed in a row, 5 s before the next (any company).
  - D1 down in a new isolate: the copy that this colo's other isolates put in the Cache API (the list, and "default" per company), used only while under 30 s old (stamped with when its query began, not when it answered), else an error. "No row" is never copied: a company made after it, in the EU, would be sent to the default (a split). 30 s is well within a move's wait (`REGION_MOVE_WAIT_MS`), so no copy from before a move or its flip is used once the move goes on. An EU company is never sent to the default on a guess.
  - In steady state no D1 read on a visit.
- **`companyDo` returns a stand-in stub** (a Proxy): `then` is undefined, every other property is an async function that resolves the region, gets the real stub once and calls it. Fetch and RPC work; RPC pipelining (`stub.x().y()`) does not, and nothing here uses it.
- **`newCompanyObject`** (company-place.ts) writes the row with `region = 'eu'` before the object's first `get`, of the EU id, without a location hint.
- **The company object checks itself** before every way in (`CompanyDO.regionGate`: each public RPC method, `fetch`, `alarm`, and `ensureInit`; a source check fails on a public method without it), until the row agrees (`ObjectRegionCheck`, `regionMismatch`): its id's jurisdiction against its row. Its company: the id it stored at /init, else its own id's name (`ctx.id.name`, filled inside the object on workerd: the workerd test proves it). A mismatch: every call refuses with a clear error, so its apps' objects and its files index are never made in the wrong region. Not known (D1 unreadable or backing off, no row): an object that ran /init, or holds tables of its own, goes on and checks again 5 s later; one with neither (a stray, or no name) refuses every call. A new company's object passes: its row is written before its first get, and it reads that row from D1 itself (within the query's 3 s), past the row back-off. The gate is the first statement of every public method (a source check).
- **App objects**: the company object knows its region from `ctx.id.jurisdiction` and passes `region` in every `HostRef`; the version record, `delete-retry` refs and edge specs carry it, so a host can be reached without D1.
- **Files**: `regionEnv(env)` in every entry point (worker fetch, scheduled, email, each Durable Object and WorkerEntrypoint constructor) replaces `env.FILES` with a router that picks the bucket by the key's company (`<companyId>/...`, `mcp-staging/<companyId>/...`). Other keys go to the default bucket. A router instead of `filesFor(env, id)` at ~200 call sites: new code is routed without thinking about it, and the check below fails a class without it. Copies between companies are get then put, so they cross buckets. A purged company's folder is emptied in both buckets (`filesEverywhere`), since its row is gone; its app folders' cleanup doesn't ask its object (that would make an empty one).
- **Copies near visitors** (app-copies.ts, app-region.ts, host-near.ts): `nearOn(env, companyId, region)` takes the region, and only `null` (the default) can say yes; `undefined` (not known) is no too, so a new caller can't forget it. Each decides with the region it has without D1: the company object its own id's (`AppsHostOptions.region`, for the records, the pushes, the code's copy), an app's object its `HostSpec.region`, the edge the `AppTarget.region` that the host lookup read with the company's row (`company.region`, host-lookup.ts) or the record's `host.region` (the cache in front), `env.ASSETS` its sandbox's (the sandbox id has the region: a moved company gets new sandboxes). The company object never puts a `copy` or a number in an EU company's record, so no code is copied and no region's object registers it even if an edge asked. `node scripts/check.mjs app-near` and `host-lookup`: an EU company listed in `APP_NEAR` (or with it `on`) has nothing in KV, no region's object, no hint.
- **Workerd on a dev machine** has no `jurisdiction()` ("not implemented"): `canBeEu` is false there and every company is in the default, as before.

## Deploy, turn on, roll back

1. Create the buckets `openpolsia-files-eu` and `openpolsia-files-eu-dev` with jurisdiction `eu`, and apply migration 0188, before this release (the deploy fails without the buckets).
2. Deploy with `EU_REGION_FROM` empty: routing only, every company in the default.
3. Prove it on Cloudflare with one EU company first (`ctx.id.jurisdiction` is "eu" in its object, its app objects and files in the EU; the workerd test can only fake this): set the region of a fresh test company by hand before its first use, or set `EU_REGION_FROM` with a list of test founders. **Proven 21 Dec 2026** with a test founder (`EU_REGION_USERS`): a new company's object and its app's database object reported `ctx.id.jurisdiction === "eu"`, and its R2 files landed in `openpolsia-files-eu`, not the default bucket.
4. Turn on: set `EU_REGION_FROM` in the same PR that updates the public texts below (a check fails when the switch and /security disagree). **Turned on from 22 Dec 2026** (`EU_REGION_FROM` 2026-12-22T00:00:00Z), with the texts below.
5. **Rollback below this release is unsafe once any EU company exists**: older code routes every company to the default, so an EU company would get a second, empty object and bucket folder. Turn `EU_REGION_FROM` off instead, and roll back only to releases that have this routing.

### The texts for the turn-on PR (date: EU_REGION_FROM's; changed with it)

- /security, "Where data lives": Accounts row adds "A location, not yet EU-only". Each company's data: "... In the EU for EU companies (below). Others: placed by Cloudflare where first used; for founders in the Middle East and Africa we ask for a place near them (a request, not a guarantee)". Files: "Cloudflare R2: in the EU for EU companies, Western Europe for the others". Copies: "... worldwide, also of EU companies". The "EU-only storage: Not yet" row becomes "EU companies: New companies of founders in Europe (from <date>): the company's object, its app databases and its files are stored only in the EU (Cloudflare's EU jurisdiction). Not EU-only: the accounts database (above), account exports, the copies near visitors, Git repos, and providers outside the EU. Requests are processed by Cloudflare worldwide. Companies made before stay where they are for now".
- /dpa §9: "The platform database is stored in Cloudflare's Western Europe region (D1: a location, not an EU-only guarantee). A company made by a founder in Europe (from <date>) is an EU company: its own database, its apps' databases and its files are stored only in the EU (Cloudflare's EU jurisdiction). Other companies' files are stored in Western Europe (R2: a location), and their own database is placed by Cloudflare where it is first used; for founders in the Middle East and Africa we ask Cloudflare to place it near the founder (a request, not a guarantee). Copies of apps' code and static files are kept near visitors worldwide, also of EU companies, and Cloudflare processes requests and may process data elsewhere to deliver and protect the service. Nothing is EU-only: the platform database, account exports, those copies and some sub-processors (Annex 3) are outside the EU." Annex 2 "Where" the same, short. The DPA's date (a new version).
- Sub-processor list, Cloudflare's region: "Global network; D1 in Western Europe; EU companies' objects and files in the EU, the others' files (R2) in Western Europe".
- compliance-pack skill: "Accounts are at Cloudflare in Western Europe. An EU company (made by a founder in Europe from <date>) keeps its own data, app databases and files in Cloudflare's EU jurisdiction; other companies' files are in Western Europe and their own data where it was first used. Copies of apps' code and files are near visitors worldwide" (and a way for the AI to see the region, or [CONFIRM]).
- Apps' own `jurisdiction` (app-config.ts NO_JURISDICTION, deployApp's note): "can't keep data in one region yet" is too strong for EU companies. Now: in an EU company "eu" is fine to remove (its apps' data is in the EU already); others still can't pin a region. The runtime's own error (app-runtime.ts `__noJurisdiction`, in the frozen runtimes) still says "can't keep Durable Objects in one region yet": a new runtime version for a text change wasn't worth it; the deploy's note says what is true for the company.
- /for/teams: "From January" dropped; it says new companies of founders in Europe, never that existing ones are in the EU.
- `whoami` shows `region` for an EU company, for the compliance-pack skill.

## The owner's choice

`createCompany` with `region: "eu"` makes the company in the EU wherever the founder is (`euChoiceOpen`, company-place.ts: once `EU_REGION_FROM` has come or for a test founder in `EU_REGION_USERS`, and only where the namespace holds EU objects; else a clear error and nothing is made). A company under another (`parent`) follows the same rule: the choice, else the founder's place, never the parent's region. Without `region`: as before. Not released on `/mcp` yet (src/mcp/unreleased.ts): only `/mcp/latest` lists and takes it, so a script can make EU companies before the stores see the parameter.

## The owner's own move: a new EU company, then everything into it

Instead of moving a company's region in place: `createCompany` region "eu", then `moveToCompany` kind "company" (src/mcp/mcp-move-company.ts, only on `/mcp/latest`): its `dryRun` is the script's plan (each app, domain bought here, repo and the phone, in order, each dry-run), and the call itself copies the rest into the new company (documents with their revision numbers and source marks, stored files get-then-put so they land in the EU bucket, company secrets sealed for it, settings where it has none, the team invited again). Then deleteCompany the old one and updateCompany slug in the new one. The recipe: skills/start-my-business/move-company.md (served only on /mcp/latest).

## The platform's D1 in the EU (step 3)

`DB` is `openpolsia-db-eu` (cbdbb5df-dd06-45c4-bbe7-1fea9a537252, made with jurisdiction `eu`), in both environments of wrangler.json. Before: `openpolsia-db` (b7167993-..., Western Europe, a location hint only). The old one stays untouched after the move as a backup (its Time Travel has the 30 days before it) and is deleted by 24 January 2027 (/security, the DPA and the compliance-pack skill say so: until then the accounts database is in the EU, not only in the EU).

The move, in daytime, a few minutes read-only (the whole runbook: PR #902's body):

1. `DB_READ_ONLY` = "1" (a Worker secret: a new version at once). `regionEnv` puts a read-only D1 in every entry point's `env.DB` (db-read-only.ts): reads go on, every write is refused at once with "The platform is being moved to the EU for a few minutes: try again shortly." (D1 trouble: a 503 with that text). Sites and apps stay up; signing in and saving changes wait. `/status.json` says `"readOnly": true`.
2. `scripts/d1-move-eu.sh <work-dir>`: checks the switch, waits 2 minutes, then until the old database's Time Travel bookmark stayed the same 60 s (B1); checks the new database is empty, `wrangler d1 export` of the old one, prepares it for import (d1-move-eu.mjs: Cloudflare's `_cf_` tables and transaction statements out, triggers after the rows, rows over D1's 100 KB statement limit in pieces by their primary key, `sqlite_sequence` as its own step), `wrangler d1 execute --file` into the new one (one transaction), compares the schema and every table's rows, exports the new one again (it must be the first export, without `_cf_`), and reads the bookmark again (B2 = B1, or without a bookmark a second export of the old one, the same as the first). Non-zero on any difference. Never deletes. `--rehearsal --target openpolsia-db-eu-rehearsal` first; `--bookmark-selftest <db>` shows whether the bookmark is a proof. Rehearsed on local D1s.
3. Ship the binding (still read-only).
4. `DB_READ_ONLY` off (`wrangler secret delete DB_READ_ONLY --env prod`).

What is lost in those minutes (writes refused, tried once): stamps and logs (last used, MCP call log and audit rows, page audits, `usage_event`), the counts of daily limits (a refused reservation refuses: sign-in links, apps' outgoing fetches on the free tier, app AI, app email, free file operations), notification emails behind a daily cap, Claude routine events, a new user's sign-up details, texts to a Twilio number (Twilio doesn't resend when the webhook fails). Refused with a 503: opening a new Open Access object (`registerOpen` rethrows). Elsewhere: a reply to the daily ideas email goes to the admins. Retried: the usage, traffic, file-total and mail-record mirrors from the companies' objects, the wallet's daily booking, Stripe and Resend webhooks (they get a 503). Not between 05:30 and 07:10 UTC: two daily crons (05:40, 07:00; the app user domains' daily charge is keyed by day).

Rollback: point `DB` back to `openpolsia-db` only while nothing was written to the new one (still read-only); later, what was written there would be lost.

## Moving (for step 2)

`region_moving_at` set: every call for the company (objects and files) throws `CompanyMovingError` ("being moved to another region right now. Try again in a minute."), and its object refuses at its next start. Isolates see it within 60 s while D1 answers. A move:

1. Set `region_moving_at`; wait `REGION_MOVE_WAIT_MS` (company-region.ts: the list's or a copy's maximum age, whichever is longer, a query's time and 5 s; 68 s now; never a number of its own), then for running cron and import runs to finish.
2. Copy the company object's data, each app object (with facets), and the R2 keys under `<id>/` and `mcp-staging/<id>/` to the new region.
3. Set `region`, clear `region_moving_at`. Delete the old objects and keys after a check.

An isolate whose D1 reads fail keeps its earlier list (or the colo's copy it took, at most 30 s old when taken) for longer, so the old objects must refuse writes once a move starts (a flag in the object itself), not rely on the list alone.

**What the move tool must do besides the wait** (`REGION_MOVE_WAIT_MS` bounds only what isolates read while D1 answers):
- **Isolates with D1 down** keep an earlier list without limit. So the first step sets a moving flag in the company's old object itself (and in each app object) before the wait, and those objects refuse every call while it is set and after the switch (they are the old copies). The wait never stands in for that flag.
- **The copies near visitors keep the company's region**: `APP_REGION` (an `AppRegion` object per company and region, its records with each app's `HostSpec`, `region` included) and `APP_COPIES` (KV: version records and edge specs with `region`), and the `delete-retry` refs. An isolate serving an app from them reaches the app object by that `region` without D1. The move freezes them before it copies (apps turned off near visitors, or their records told to forget, as when the feature is turned off for a company), and writes them again with the new region after the switch, before the apps are on again. Then no visit reaches the old app objects by a stored region.
- **Into the EU**: no copy near visitors is written for the company once it is there (`nearOn` says no), and its object tells its regions to forget at its next change; the old copies in KV (code, files, hints) expire after 7 days, so the move deletes them (`dropCopies`).
- **Alarms**: the new object (and each app object) gets its alarm set again after the copy (the cron, held writes, mail counts); Cloudflare drops an alarm after 6 failed retries, so one that failed in the old object during the move is not carried over by itself.
- After the switch, the old objects and keys are deleted only once nothing above can still reach them.

## Logs

The platform's own logs (Workers Logs, `console.*`) and Analytics Engine (`APP_VISITS`) are not in the EU. They hold ids (company, app, version, Stripe), counts, sizes, statuses, error codes and kinds, hostnames and fixed words; never documents, email bodies or subjects, file contents, visitors' personal data, or an app's error text (`errorKind` in log-text.ts: "TypeError", the text stays in the company's object: `last_error`, the app's logs). Errors of the platform's own calls are logged cut to 120-200 characters (`String(e).slice`); a provider's error may name what it was about.

## Checks

`node scripts/check.mjs company-region`: the list (one load at a time, the background refresh, the maximum age, the timeout and back-off of the list and of rows, the colo's copy: its 30 s, no "no row", a move and its flip), the moving error, never the default for an EU company, the EU ids, the object's own check, a new company of a founder in Europe (and not while EU_REGION_FROM is off), the trash, file routing; source checks: no `COMPANY_DO` get/idFromName (also with `!` or `?`) outside company-region.ts and company-place.ts, `APP_HOST`/`APP_CRON`/`APP_IMPORT` only through `inRegion`, `regionEnv` in every entry point, `FILES_EU` read only in region-files.ts, wrangler.json binds it in the EU, and /security agrees with `EU_REGION_FROM` and with where `DB` is (the EU database: the accounts database in the EU and the old one's backup deleted by 24 January 2027 in /security, the DPA, the sub-processor list and the compliance-pack skill). A workerd test runs the stand-in stub on real stubs, D1 and R2 (jurisdiction faked).
