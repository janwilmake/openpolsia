# EU region (step 1 of 3)

21 Dec 2026. A company can live in Cloudflare's EU jurisdiction. New companies of founders in Europe (`placeForFounder` weur or eeur) are made there from `EU_REGION_FROM` (ISO time; empty: off): 2026-12-22T00:00:00Z in production. Existing companies stay until the move (step 2). The platform's D1 is step 3. Design background: research/eu-storage.md.

## What is in the EU for an EU company

| Data | How |
|---|---|
| The company's object (`COMPANY_DO`) | `COMPANY_DO.jurisdiction("eu").idFromName(id)` |
| Apps' objects (`APP_HOST`), with their facets: app databases, D1, KV, queues | `hostStub` uses `APP_HOST.jurisdiction("eu")` when the spec has `region: "eu"` |
| Cron and import runners (`APP_CRON`, `APP_IMPORT`) | the same jurisdiction (transient run state) |
| Files, apps' R2 buckets, the trash, staged uploads | R2 bucket `openpolsia-files-eu` (jurisdiction `eu`), bound as `FILES_EU` |

Not in the EU: the platform's D1 (Western Europe), `APP_COPIES` (KV) and `APP_REGION` copies near visitors (worldwide, as for every company), Git repos (Artifacts), account exports (`account-exports/`, default bucket: account-level like D1), providers outside the EU. Requests are processed wherever Cloudflare receives them. AI models outside the EU, phone and Git repos work only after the founder's yes (below).

## Services outside the EU: only after the founder's yes

24 Dec 2026, the founder's decision. In an EU company, AI models outside the EU, phone and Git repos work only after the founder's yes. One switch for the three (`outside-eu.ts`), off by default; other companies don't read it (their region comes from the list, no D1 read).

| Service | What leaves, to whom | Where it is refused |
|---|---|---|
| AI models | what a model is sent: to Workers AI (worldwide, no EU pin; it stores nothing) or the maker (Anthropic, OpenAI, Google) | apps' `env.AI` and the libraries (the company's hold before each call: `apps.ts aiHold`, `app-ai.ts holdRefusal`; not in an app's door), readFile's image descriptions (`file-read.ts`), meeting transcripts and summaries (`meet-events.ts`), live captions in a meeting preset (`meet.ts`, `transcription_enabled`: RealtimeKit's speech to text). Turning a PDF or a page into text uses no model and stays |
| Phone | calls, texts, recordings, voicemail: Twilio, US | `enablePhone`, `buyNumber` (`phone.ts`), WhatsApp (`whatsapp.ts`), the apps' phone key (`apps.ts phoneKey`), every incoming call, text and WhatsApp message (`phone-hook.ts`, unread: 503 so Twilio tries again), a phone moved in (`phone-move.ts`). A live number (on from before, or the yes taken back) is suspended at Twilio (`suspendPhone` "eu": numbers kept, no grace), by the turn-off itself and by the 15-minute check (not a setup that isn't finished); the yes resumes it after the checks the stop skipped (card, wallet, unpaid numbers, today's and the month's cap), else it stops for that reason, its grace from then |
| Git repos | files and history: Cloudflare Artifacts, no EU pin | `createRepo`, `importRepo`, `commitFolder`, `pushLink`, an app's live source (`repos.ts`). Existing repos stay readable; a move's copy (`copyRepoFrom`) isn't refused |

- **The refusal** says in one line what leaves and to whom, and gives `https://<site>/outside-eu/<company id>`. A state that can't be read: "try again", never a guess.
- **The yes**: that page, signed in as the owner (a POST, same origin), or the owner's yes in the chat with "Confirm in the chat" on (`confirm-in-chat.ts`, act `outsideEu`: the refused answer of phone, phoneNumber, createRepo, importRepo, commitFolder, repoPushLink or readFile gets a code). No MCP tool, description or schema changed (store-review freeze): only answers (the refusals, whoami's `outsideEu`).
- **Off again**: the same page, the owner or an admin. Phone is suspended (numbers kept, their monthly fees go on; close phone to stop them); the apps lose the phone key at once (`/phone/changed`).
- **Copies of the switch**: 30 s per isolate. The page and the chat wait for `/phone/changed` to the company's object (MCP tools, apps' AI), which forgets its copy, so the retry right after the yes goes through. Other isolates (the phone hook) within 30 s. A missing company id (an object that never stored it) reads as not known: refused.
- **Stored**: `company.outside_eu_at` and `outside_eu_by` (migration 0197, apply by hand before deploy; until then every EU company reads as off), through the trash, a restore and a move. Each change in the company's activity (`company.outsideEu`). The company page shows it in one row.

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

## Moving (for step 2)

`region_moving_at` set: every call for the company (objects and files) throws `CompanyMovingError` ("being moved to another region right now. Try again in a minute."), and its object refuses at its next start. Isolates see it within 60 s while D1 answers. A move:

1. Set `region_moving_at`; wait `REGION_MOVE_WAIT_MS` (company-region.ts: the list's or a copy's maximum age, whichever is longer, a query's time and 5 s; 68 s now; never a number of its own), then for running cron and import runs to finish.
2. Copy the company object's data, each app object (with facets), and the R2 keys under `<id>/` and `mcp-staging/<id>/` to the new region.
3. Set `region`, clear `region_moving_at`. Delete the old objects and keys after a check.

An isolate whose D1 reads fail keeps its earlier list (or the colo's copy it took, at most 30 s old when taken) for longer, so the old objects must refuse writes once a move starts (a flag in the object itself), not rely on the list alone.

**What the move tool must do besides the wait** (`REGION_MOVE_WAIT_MS` bounds only what isolates read while D1 answers):
- **Isolates with D1 down** keep an earlier list without limit. So the first step sets a moving flag in the company's old object itself (and in each app object) before the wait, and those objects refuse every call while it is set and after the switch (they are the old copies). The wait never stands in for that flag.
- **The copies near visitors keep the company's region**: `APP_REGION` (an `AppRegion` object per company and region, its records with each app's `HostSpec`, `region` included) and `APP_COPIES` (KV: version records and edge specs with `region`), and the `delete-retry` refs. An isolate serving an app from them reaches the app object by that `region` without D1. The move freezes them before it copies (apps turned off near visitors, or their records told to forget, as when the feature is turned off for a company), and writes them again with the new region after the switch, before the apps are on again. Then no visit reaches the old app objects by a stored region.
- **Alarms**: the new object (and each app object) gets its alarm set again after the copy (the cron, held writes, mail counts); Cloudflare drops an alarm after 6 failed retries, so one that failed in the old object during the move is not carried over by itself.
- After the switch, the old objects and keys are deleted only once nothing above can still reach them.

## Checks

`node scripts/check.mjs company-region`: the list (one load at a time, the background refresh, the maximum age, the timeout and back-off of the list and of rows, the colo's copy: its 30 s, no "no row", a move and its flip), the moving error, never the default for an EU company, the EU ids, the object's own check, a new company of a founder in Europe (and not while EU_REGION_FROM is off), the trash, file routing; source checks: no `COMPANY_DO` get/idFromName (also with `!` or `?`) outside company-region.ts and company-place.ts, `APP_HOST`/`APP_CRON`/`APP_IMPORT` only through `inRegion`, `regionEnv` in every entry point, `FILES_EU` read only in region-files.ts, wrangler.json binds it in the EU, and /security agrees with `EU_REGION_FROM`. A workerd test runs the stand-in stub on real stubs, D1 and R2 (jurisdiction faked).
