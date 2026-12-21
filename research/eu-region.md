# EU region (step 1 of 3)

21 Dec 2026. A company can live in Cloudflare's EU jurisdiction. New companies of founders in Europe (`placeForFounder` weur or eeur) are made there from `EU_REGION_FROM` (ISO time; empty: off): 2026-12-22T00:00:00Z in production. Existing companies stay until an operator moves them (step 2, "Moving" below). The platform's D1 is step 3. Design background: research/eu-storage.md.

## What is in the EU for an EU company

| Data | How |
|---|---|
| The company's object (`COMPANY_DO`) | `COMPANY_DO.jurisdiction("eu").idFromName(id)` |
| Apps' objects (`APP_HOST`), with their facets: app databases, D1, KV, queues | `hostStub` uses `APP_HOST.jurisdiction("eu")` when the spec has `region: "eu"` |
| Cron and import runners (`APP_CRON`, `APP_IMPORT`) | the same jurisdiction (transient run state) |
| Files, apps' R2 buckets, the trash, staged uploads | R2 bucket `openpolsia-files-eu` (jurisdiction `eu`), bound as `FILES_EU` |

Not in the EU: the platform's D1 (Western Europe), `APP_COPIES` (KV) and `APP_REGION` copies near visitors (worldwide, as for every company), Git repos (Artifacts), account exports (`account-exports/`, default bucket: account-level like D1), providers outside the EU. Requests are processed wherever Cloudflare receives them.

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

## Moving (step 2)

An existing company moves to the EU by an operator, never by the founder or their AI (no MCP tool): `scripts/move-region.mjs` drives the admin API, `POST /admin/api/region-move/<step>` `{company, to: "eu"}` (src/platform/region-move.ts; each call in admin_audit and the company's activity). The steps in the company's object are src/platform/region-move-object.ts (`CompanyDO.regionMove`), its storage's copy region-move-storage.ts, an app object's side `AppHost.regionMove`.

```
node scripts/move-region.mjs <company id or slug> eu               # preflight only, nothing changes
node scripts/move-region.mjs <company> eu --go                     # the move; again after a failure: it goes on
node scripts/move-region.mjs <company> eu --status
node scripts/move-region.mjs <company> eu --abort                  # before the switch
node scripts/move-region.mjs <company> eu --delete-old             # a day after the switch at the earliest
```

Every step can run again: what it did is in the row (`region`, `region_moving_at`), the old object's hold and record (`regionMove:` keys) and its list of app objects (`region_move_object`), none of which is copied. `status` says the next step.

1. **preflight** (nothing changes): the EU company object answers `ctx.id.jurisdiction === "eu"` from inside, one app object's EU copy too; a probe key (`status/region-move-probe/<uuid>`, no company's) is put, read and deleted in the EU bucket; the EU object and bucket hold nothing of the company. Sizes: rows and bytes per table and keys of the company object, app objects per app and environment, R2 keys and bytes under `<id>/` and `mcp-staging/<id>/`. Blockers: retired database facets not yet deleted (not copied), an app moving to another company, a company in the trash, an object whose class no version has, a key over one put's 5 GiB.
2. **drain**: the old object's hold says "draining": it works on, but starts no cron runs, import pages or import job steps; objects of deleted apps are swept. Until no cron run is open (`app_cron_run`, within the cron timeout), no import page is leased and `app_object_sweep` is empty. This comes before `region_moving_at`, because their reports reach the object only while the row lets them.
3. **freeze**: the hold says "frozen": the object refuses every call but the move's (`regionGate`), its alarm is kept in the record and taken off. The copies near visitors are emptied: each region in `app_region` forgets the company (`AppRegion.forget`), `APP_COPIES` loses its keys (`dropCopies`). Then `region_moving_at`. The app objects are listed (`region_move_object`).
4. **freeze-objects**: each app object gets its mark (`host_moved`): from then on it refuses every visit, call, alarm and operation but the move's reads (counts, export), its facet stopped (open WebSockets close), its alarm kept and taken off. One still busy after 15 s is asked again.
5. **wait** `REGION_MOVE_WAIT_MS` from `region_moving_at` (the constant: 68 s now).
6. **copy-company**: the object's SQLite tables (rows by rowid; WITHOUT ROWID by offset), then its keys, in pages by RPC into the EU object (first emptied; marked with the move's id); indexes, views, triggers and `sqlite_sequence` after the rows. Rows and bytes per table and the key count compared. An error: from the start next time.
7. **copy-objects**: each app object through the app's own sandbox, the wrapper's move ops as a move to another company (export, import, counts: its database and its keys), 2 MB pages, the cursor kept after each; the new AppHost learns who it is from the import's spec (the company object is moving), never over another incarnation. Counts compared at the end. Not copied: the wrapper's own `_openpolsia_` tables (restore points, the import and served marks).
8. **copy-files**: every key under `<id>/` and `mcp-staging/<id>/` into the EU bucket, body, content headers and custom metadata, R2 checking the MD5 where the old etag is one.
9. **verify**: both sides again: the company object's counts, each app object's, every key's size and MD5 (a multipart etag: the size). A difference: copied again.
10. **switch**: the new object's copies bookkeeping emptied (`app_region`, `app_near`, `app_near_owed`, `app_code_old`), then `region = 'eu'`, `region_moving_at` cleared in one update, then the old hold says "moved".
11. **rearm**: the new object's alarm in a minute (its handler sets what is due: crons, held writes, mail counts, the trash; isolates may say "moving" that long), each new app object gets the old one's alarm. The copies near visitors come back as before a first visit: a region asks the new object (registering in its `app_region`), whose records and code name the EU.

**abort** (only before the switch): the EU keys and the EU objects deleted (each app object's copy wiped, the company object emptied if it is this move's), each old app object's mark removed and its alarm back, the old object's hold and list gone and its alarm set, `region_moving_at` cleared. The company is as before.

**delete-old** (a day after the switch at the earliest, `REGION_OLD_KEEP_MS`): refused if a key under the old prefixes was written after the switch (copy it by hand first). The old keys deleted, each old app object's data deleted (its mark stays), the old company object emptied but for its hold and record. The old objects keep refusing whatever still finds them.

`delete-retry` refs need no change: a ref without `region` names an object of a deleted app in the default region, which is where it still is.

Not tested off Cloudflare: a real jurisdiction (workerd has none: the EU side is a second namespace), the Worker's time and subrequest limits on a large company (each step stops after 20 s and is asked again; R2 copies 300 keys a call), RPC with large pages, `ctx.id.name` in the EU namespace.

### Why each part

`region_moving_at` set: every call for the company (objects and files) throws `CompanyMovingError` ("being moved to another region right now. Try again in a minute."), and its object refuses at its next start. Isolates see it within 60 s while D1 answers; `REGION_MOVE_WAIT_MS` (company-region.ts: the list's or a copy's maximum age, whichever is longer, a query's time and 5 s; never a number of its own) bounds that.

- **Isolates with D1 down** keep an earlier list without limit, so the old company object and each app object refuse every call by a flag of their own (the hold, `host_moved`), set before the wait and kept after the switch (they are the old copies). The wait never stands in for that flag.
- **The copies near visitors keep the company's region**: `APP_REGION` (an `AppRegion` object per company and region, its records with each app's `HostSpec`, `region` included) and `APP_COPIES` (KV: version records and edge specs with `region`). An isolate serving an app from them reaches the app object by that `region` without D1. So they are emptied before the copy (every region that may serve a record is in `app_region`: it registers each time it asks), and filled again from the new object after the switch, on demand.
- **Alarms**: Cloudflare drops an alarm after 6 failed retries, so the new objects get theirs set again, not carried over by themselves.
- After the switch, the old objects and keys are deleted only once nothing above can still reach them.

## Checks

`node scripts/check.mjs company-region`: the list (one load at a time, the background refresh, the maximum age, the timeout and back-off of the list and of rows, the colo's copy: its 30 s, no "no row", a move and its flip), the moving error, never the default for an EU company, the EU ids, the object's own check, a new company of a founder in Europe (and not while EU_REGION_FROM is off), the trash, file routing; source checks: no `COMPANY_DO` get/idFromName (also with `!` or `?`) outside company-region.ts and company-place.ts, `APP_HOST`/`APP_CRON`/`APP_IMPORT` only through `inRegion`, `regionEnv` in every entry point, `FILES_EU` read only in region-files.ts, wrangler.json binds it in the EU, and /security agrees with `EU_REGION_FROM`. A workerd test runs the stand-in stub on real stubs, D1 and R2 (jurisdiction faked).

`node scripts/check.mjs region-move`: the move's steps in Node (status's next step, the wait, refusals that change nothing, counts and R2 lists compared, an app object's copy started over, the members it reads by name) and in workerd: a company moved step by step with real D1, Durable Objects and two R2 buckets (rows, rowids, indexes, triggers, views, `sqlite_sequence`, keys of every kind, files with their metadata), an abort, delete-old after a day, and an app object through the wrapper's move ops (jurisdiction faked).
