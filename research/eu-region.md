# EU region (step 1 of 3)

21 Dec 2026. A company can live in Cloudflare's EU jurisdiction. New companies of founders in Europe (`placeForFounder` weur or eeur) are made there. Existing companies stay until the move (step 2). The platform's D1 is step 3. Design background: research/eu-storage.md.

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
- **`company-region.ts`** is the one way to a company's object: `companyDo(env, companyId)`. Its region comes from an isolate-wide list of the companies not in the default (refreshed when older than 30 s, one load at a time, a covering partial index) plus the company's own row once (a new EU company isn't on another isolate's list yet). An unreadable list with no earlier copy, or an unreadable row, throws: an EU company is never sent to the default. A list that can't be refreshed is used as it was (logged).
- **`companyDo` returns a stand-in stub** (a Proxy): `then` is undefined, every other property is an async function that resolves the region, gets the real stub once and calls it. Fetch and RPC work; RPC pipelining (`stub.x().y()`) does not, and nothing here uses it.
- **`newCompanyObject`** (company-place.ts) writes the row with `region = 'eu'` before the object's first `get`, of the EU id, without a location hint.
- **App objects**: the company object knows its region from `ctx.id.jurisdiction` and passes `region` in every `HostRef`; the version record, `delete-retry` refs and edge specs carry it, so a host can be reached without D1.
- **Files**: `regionEnv(env)` in every entry point (worker fetch, scheduled, email, each Durable Object and WorkerEntrypoint constructor) replaces `env.FILES` with a router that picks the bucket by the key's company (`<companyId>/...`, `mcp-staging/<companyId>/...`). Other keys go to the default bucket. A router instead of `filesFor(env, id)` at ~200 call sites: new code is routed without thinking about it, and the check below fails a class without it. Copies between companies are get then put, so they cross buckets. A purged company's folder is emptied in both buckets (`filesEverywhere`), since its row is gone.
- **Workerd on a dev machine** has no `jurisdiction()` ("not implemented"): `canBeEu` is false there and every company is in the default, as before.

## Moving (for step 2)

`region_moving_at` set: every call for the company (objects and files) throws `CompanyMovingError` ("being moved to another region right now. Try again in a minute."). Isolates see it within 30 s. A move:

1. Set `region_moving_at`; wait over 30 s (the list's age), then for running cron and import runs to finish.
2. Copy the company object's data, each app object (with facets), and the R2 keys under `<id>/` to the new region.
3. Set `region`, clear `region_moving_at`. Delete the old objects and keys after a check.

An isolate whose D1 read fails keeps its earlier list for longer than 30 s, so the old objects must refuse writes once a move starts (a flag in the object itself), not rely on the list alone. Deletes and trash should wait while `region_moving_at` is set.

## Checks

`node scripts/check.mjs company-region`: the cache, the moving error, never the default for an EU company, the EU ids, a new company of a founder in Europe, the trash, file routing; source checks: no `COMPANY_DO` get/idFromName outside company-region.ts and company-place.ts, `APP_HOST`/`APP_CRON`/`APP_IMPORT` only through `inRegion`, `regionEnv` in every entry point, `FILES_EU` read only in region-files.ts, wrangler.json binds it in the EU. A workerd test runs the stand-in stub on real stubs, D1 and R2 (jurisdiction faked).

## Before deploy

Create the buckets `openpolsia-files-eu` and `openpolsia-files-eu-dev` with jurisdiction `eu`, and apply migration 0188, before the code ships.
