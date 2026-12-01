# Prototype: app runtime on Worker Loader + Durable Object facets

Question: can founder apps get throughput like regular Workers, with each app
database a real Durable Object of up to ~10 GB, using only what OpenPolsia
already uses (Worker Loader `LOADER` and DO facets), without Workers for
Platforms?

Short answer: **go, with caveats** (see [Recommendation](#recommendation)).

Measured on 2026-11-30 (22:45-23:15 UTC) from one Mac over the internet
(round trip to the nearest Cloudflare location ~23 ms) against two separate
workers on workers.dev: `openpolsia-proto-runtime` (this folder) and
`openpolsia-proto-baseline` (`baseline/`, returns the same 11-byte JSON).
Production was not touched.

## What was built

```
                    ┌──────────────────────── openpolsia-proto-runtime ────────────────────────┐
 /s/<app>           │ edge Worker ── LOADER.get(app:version) ── app's fetch handler            │  stateless: no DO on the hot path
 /db/<co>/<app>/<db>│ edge Worker ── AppHost DO (idFromName co:app:db) ── facet "app" (App)  │  one DO per database
 /co/<co>/<app>     │ edge Worker ── CompanyLike DO (one per company) ── LOADER app           │  today's shape, for contrast
 /cof/<co>/<i>      │ edge Worker ── CompanyLike DO ── facet f<i> (variant i)                  │  10-worker test with facets
                    │ ControlPlane DO: holds the app code (stands in for CompanyDO)            │
                    └──────────────────────────────────────────────────────────────────────────┘
```

- `src/index.ts`: the edge Worker and the three DO classes (`AppHost`,
  `CompanyLike`, `ControlPlane`; migration `v1`, `new_sqlite_classes`).
- `src/test-app.ts`: the test app (default `fetch` + `class App` with SQLite:
  `read` = 1 row read, `write` = 1 insert, `sleep`, `fill`, `size`, `clear`).
- Code loading: `LOADER.get(id, cb)` with `limits: { cpuMs: 500, subRequests: 50 }`
  (the storage test app: `cpuMs: 30000`). The callback asks the ControlPlane
  DO for the source only on a cold load. Which version is live is cached per
  isolate for 60 s, so a warm stateless request touches no DO at all.
- `bench/run.mjs` (autocannon, every latency kept for exact percentiles),
  `bench/same-worker.mjs`, `bench/analytics.mjs`; raw numbers in
  `bench/results/*.json`.

## Results

### a. Stateless: plain Worker vs edge-loaded Dynamic Worker (20 s each)

| Path | Concurrency | Requests | req/s | p50 ms | p95 ms | p99 ms | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| baseline Worker | 50 | 40,311 | 2,013 | 23.3 | 28.8 | 41.8 | 0 |
| edge + Worker Loader | 50 | 38,798 | 1,939 | 24.4 | 31.4 | 43.3 | 0 |
| baseline Worker | 200 | 77,881 | 3,887 | 44.8 | 72.0 | 125.6 | 0 |
| edge + Worker Loader | 200 | 86,202 | 4,302 | 41.9 | 52.8 | 85.8 | 0 |

Both are limited by the client (one Mac: ~4k req/s at c200, latency rising
from 23 to ~43 ms is client/network queueing), not by Cloudflare. Within that
ceiling the loaded app is indistinguishable from a plain Worker (about +1 ms
at p50 at c50; the c200 difference is noise). Server-side, a warm request
spends ~0 ms of measurable wall time in the edge Worker.

### Cold start (20 sequential requests each)

| Case | client p50 / p95 ms | server p50 / p95 ms | loader callback ran |
|---|---|---|---:|
| baseline Worker | 23.5 / 72.3 | – | – |
| edge, warm (same code id) | 25.6 / 39.0 | 0 / 14 | 0 / 20 |
| edge, **new code id** (cold load) | 47.3 / 74.9 | 21 / 42 | 20 / 20 |
| AppHost, warm (same database) | 43.0 / 96.6 | 20 / 23 | 0 / 20 |
| AppHost, **new database** (new DO + facet, same code) | 295.5 / 380.4 | 273 / 358 | 18 / 20 |
| company DO, warm | 33.2 / 272.9 | 10 / 248 | 1 / 20 |
| company DO, new code id | 48.3 / 62.0 | 25 / 40 | 20 / 20 |

- A cold load of new code costs ~20 ms (of which ~7 ms is fetching the code
  from the control-plane DO; the module here is small, ~3 KB).
- The first request to a brand-new database costs ~270 ms (creating the DO
  and its SQLite, starting the facet; the code had to be loaded on that
  machine too in 18 of 20). This happens once per database, not per request.
- A warm AppHost request costs ~20 ms server-side: the round trip from the
  edge to wherever the DO lives (the DO stays where it was created).
- Server times use `Date.now()`, which only advances on I/O in Workers, so 0
  means "no I/O wait", not "free".

### b. Stateful, one database (one AppHost DO, one facet)

| Op | Concurrency | Requests | req/s | p50 ms | p95 ms | p99 ms | max ms | HTTP errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| read (1 row) | 50 | 19,026 | 950 | 50.0 | 84.9 | 112.6 | 442 | 0 |
| read (1 row) | 200 | 24,443 | 1,220 | 154.2 | 214.9 | 238.5 | 1,837 | 0 |
| write (1 insert) | 50 | 18,365 | 917 | 49.2 | 92.0 | 148.6 | 295 | 0 |
| write (1 insert) | 200 | 23,395 | 1,167 | 158.9 | 234.8 | 347.0 | 2,774 | 0 |
| write (1 insert) | 400 | 22,191 | 1,105 | 274.5 | 755.2 | 3,662.5 | 17,406 | 0 (77 client socket errors) |

One database tops out at **~1.1-1.2k req/s**, read or write (the client
could send 4k). Above that the DO queues instead of failing: no
"overloaded" errors at 400 in flight, but p99 grows to 3.7 s and the slowest
request took 17 s. So the limit shows up as latency first.

### c. Stateful, 100 databases in parallel (c200, 20 s)

| Op | Requests | req/s | p50 ms | p95 ms | p99 ms | Errors |
|---|---:|---:|---:|---:|---:|---:|
| read | 87,383 | 4,363 | 39.7 | 64.5 | 91.5 | 0 |
| write | 84,383 | 4,214 | 42.1 | 66.9 | 83.4 | 0 |

Spread over 100 AppHosts the stateful path runs at the client's ceiling, the
same as the plain baseline Worker at c200 (3,887 req/s, p50 44.8 ms). Total
capacity grows with the number of databases.

### d. Today's shape: every request through one company DO (c50 / c200, 20 s)

| Concurrency | Requests | req/s | p50 ms | p95 ms | p99 ms | Errors |
|---:|---:|---:|---:|---:|---:|---:|
| 50 | 12,315 | 615 | 81.4 | 113.0 | 136.4 | 0 |
| 200 | 14,896 | 743 | 241.9 | 384.8 | 1,336.7 | 0 |

The same stateless app, routed through one DO per company, caps at
**~600-750 req/s for the whole company** (all its apps share it), with p50
81-242 ms. That is ~6x below what the edge path did in this test (and the
edge figure is only the client's limit). Calling the loaded app's entrypoint
from inside a DO was also slower per request than calling a facet (743 vs
1,167-1,220 req/s for one DO).

### d. The 10 Dynamic Workers limit (one DO, `sleep 3 s` requests in parallel)

| Test | Sent at once | Succeeded (3 s) | Failed at once (~35-140 ms, HTTP 503) |
|---|---:|---:|---:|
| 12 distinct loaded apps via `getEntrypoint` | 12 | 10 | 2 |
| 20 distinct loaded apps via `getEntrypoint` | 20 | 10 | 10 |
| 12 distinct facets (each a different loaded app) | 12 | 10 | 2 |
| 20 requests to the **same** loaded app in one DO | 20 | 20 | 0 |
| 20 requests to the **same** facet in one AppHost | 20 | 20 | 0 |
| 20 requests to the same app at the edge | 20 | 20 | 0 |

Error text: `Dynamic worker concurrency limit exceeded: each request may have
up to 10 concurrent dynamic worker invocations. Wait for one to finish before
starting another.`

- Verified: the limit is per DO, counts **distinct** Dynamic Workers with a
  request in flight (entrypoints and facets alike), and the 11th **fails
  immediately**; it does not queue. Which requests lose is arbitrary (not
  simply the last ones sent).
- Many concurrent requests to one Dynamic Worker are fine.
- Today, CompanyDO gives each (app, environment, version, plan, secrets,
  payments, script) its own loader id. A company with more than 10 of those
  busy at the same moment (e.g. a few slow apps plus previews) gets random
  hard errors. AppHost holds one facet only, and the edge path runs each
  request in its own invocation, so the new design never comes near this.

### e. Facet storage (one facet, one AppHost)

| Step | Result |
|---|---|
| Writes | 40 requests × 32 rows × 1 MiB `randomblob` (incompressible), 0.42 s per request (p50, client), 18 s in total |
| Facet `ctx.storage.sql.databaseSize` at the end | **1,345,585,152 bytes (1.25 GiB, 1,280 rows)**; no error, no slowdown, no cap at 128 MB / 1 GB |
| Parent (AppHost) `databaseSize` at the same time | 4,096 bytes |
| After `DELETE FROM blobs` | 1,658,880 bytes (the file shrinks; no VACUUM needed) |
| After `ctx.facets.delete("app")` + `ctx.storage.deleteAll()` | facet starts empty again (16,384 bytes); parent 4,096 bytes |

- Verified: a facet's database is separate from its parent's and can grow
  past 1 GB; `databaseSize` in the parent does **not** include its facets, so
  metering has to ask each facet (or the facet must report, as the current
  wrapper does with `x-app-db-bytes`).
- Verified in analytics (see f): the facet's bytes are counted in the
  parent's namespace storage total.
- Not verified: whether the parent and its facets share one 10 GB cap
  (would need writing ~10 GB; outside this test's budget). The design keeps
  one facet per AppHost, so it doesn't matter much either way.
- Cleaned up: both the test database and the parent's storage were deleted.
  A second facet with 256 MiB (`stor:big:keep256`, 269,131,776 bytes; its
  parent again reported 4,096) was kept for ~1.5 h only to see how storage
  shows up in analytics (see f), then deleted the same way.

### f. Billing / analytics (GraphQL Analytics, wrangler OAuth token)

Queried for 22:30 UTC onwards (last run 00:46 UTC) with `bench/analytics.mjs` (raw output in
`bench/results/analytics.json`, schema in `analytics-schema.json`).

| Dataset | What it showed for the prototype |
|---|---|
| `workersInvocationsAdaptive` (filtered to the 2 scripts) | 566,850 invocations, matching the ~564k client requests. `scriptName` comes back as `__unknown__` for both new scripts (the filter on script name still works). |
| `workersInvocationsAdaptive` (all `__unknown__`) | 700,108: **~133k more** than the scripts' own count, matching the 132k requests served by an edge-loaded app. So each edge-loaded request seems to be **2 Worker invocations** (the edge Worker + the Dynamic Worker), and the second one has no script, app or loader id to group by. |
| `durableObjectsInvocationsAdaptiveGroups` | Per namespace **and per object**, with the object's `idFromName` name (e.g. `bench-co:t1:single`, 108,298 requests). Outer requests: AppHost 280,527, CompanyLike 27,557, ControlPlane 725 (RPC; mostly meta lookups). |
| same, `scriptVersion = ""` | Calls into a loaded app *from inside a DO* (facets and `getEntrypoint`) show up as **extra invocations in the parent's namespace and object**: CompanyLike 27,449 (≈1 per request), AppHost 172k. But they are logged late (all bunched under 1-2 minutes, not when they happened), and the hot single-key object's 108k facet calls were **missing** after 35 minutes. Not reliable for metering. |
| `durableObjectsPeriodicGroups` | Per namespace and per object (`name` included): `rowsRead`, `rowsWritten`, `cpuTime`, `activeTime`, `duration` (GB-s), `subrequests`. **Facet SQL work is attributed to the parent object**: AppHost 152,507 rows written (≈ 148k write requests + 1.5k large rows), `stor:big:fill-…` 2,568 rows written for 1,280 blobs, `bench-co:t1:single` 64,604. Total AppHost duration 243 GB-s, CPU 158 s. Each facet call counts as one subrequest of the parent (280,573). |
| `durableObjectsStorageGroups` | No rows at all in the window, for any namespace. |
| `durableObjectsSqlStorageGroups` | Per **namespace only** (no object id), a snapshot about every 1.5 h (23:11, then 00:38 UTC). At 00:38 the AppHost namespace held **269,639,680 bytes** = the 256 MiB facet (269,131,776 bytes by its own `databaseSize`) + ~0.5 MB of parent and small databases. **Facet storage is counted under the parent's namespace**, even though the parent's own `databaseSize` excludes it. The 1.25 GiB test (deleted within minutes) fell between snapshots and never showed up. |

What this means for metering:
- Per database (= per AppHost object, named `company:app:db`): rows read and
  written, CPU, active time and GB-s are available from
  `durableObjectsPeriodicGroups`, with the facet included. Good enough to
  reconcile and bill per company afterwards.
- Per app on the edge path: nothing usable. The Dynamic Worker invocations
  are counted (and probably billed) but carry no app identity. We must count
  requests and CPU ourselves in the edge Worker.
- Storage per database: not in analytics (namespace totals only, every
  ~1.5 h, short-lived data can fall between snapshots). Facet bytes do land
  in the parent's namespace total, so they are presumably billed like any DO
  storage. Per database, use `databaseSize` reported by the facet, as today.
- Billing of facets (DO requests? double-counted invocations?) is not
  documented; the data above suggests a stateful request is 1 DO request +
  1 facet invocation, and an edge request is 2 Worker invocations. Check the
  account's invoice/usage page after a billing cycle before pricing plans.

## Verified vs not verified

Verified:
- Edge-loaded app throughput and latency equal a plain Worker, up to the
  ~4k req/s one client can generate; no errors in ~132k edge-loaded requests.
- Cold load of new code at the edge: ~+20 ms; new database: ~+270 ms once.
- One database (AppHost + one facet) does ~1.1-1.2k req/s, read or write;
  overload shows as queueing latency, not errors (up to 400 in flight).
- 100 databases scale linearly to the client's ceiling.
- Today's one-DO-per-company path caps at ~600-750 req/s per company.
- The 10 Dynamic Workers limit: per DO, distinct workers, hard immediate
  failure, facets included; not triggered by concurrency to one worker.
- One facet stores 1.25 GiB; parent `databaseSize` excludes facets; DELETE
  shrinks the file; `facets.delete` removes it.
- Analytics: facet SQL rows, CPU and GB-s are attributed to the parent object
  (per `idFromName` name); facet bytes to the parent's namespace storage.

Not verified:
- Throughput above ~4.3k req/s (client limit); Cloudflare's per-account or
  per-location limits for Worker Loader were not reached.
- A database above 1.25 GiB, and whether facets share the parent's 10 GB.
- Exact pricing of Dynamic Workers and facets (beta, undocumented); see the
  analytics section for what can be metered.
- Memory limits, cold loads of large apps (the test app is ~3 KB), and
  behaviour across many locations (all tests came from one place).

## Recommendation

**Go, with caveats.** Serve stateless requests at the edge via Worker
Loader, and give each app database its own `AppHost` DO hosting the app's
`App` class as one facet. Keep CompanyDO as the control plane only (code,
settings, secrets, counters), off the request path.

Why: today's path is the bottleneck (~600-750 req/s per company, shared by
all its apps, and random hard errors past 10 busy app sandboxes). The new
path matched a plain Worker for stateless requests and scaled linearly with
databases, using only `LOADER` and facets.

Caveats:
- One database is still one DO: ~1k req/s and single-threaded. Apps that need
  more must split their data over several databases (`dbName`), and the
  runtime should shed load (fail fast with 503) before the DO queue reaches
  seconds.
- Facet billing and the shared-10 GB question are undocumented; keep our own
  metering (below) and confirm with Cloudflare before selling 10 GB.

Main changes the real build needs:
1. **Code-loading cache.** The edge has to know the live version without
   asking CompanyDO: cache `{app → version, limits, flags}` per isolate (short
   TTL) backed by the Cache API or KV, invalidated on deploy (new version =
   new loader id, so stale isolates just keep serving the old one until the
   TTL). The loader callback fetches code (and secrets) from CompanyDO only
   on a cold load.
2. **Logs and counters off the hot path.** No synchronous write to CompanyDO
   per request: count and capture logs in the edge isolate and flush with
   `ctx.waitUntil` in batches (or Analytics Engine), and report the
   database size from the facet the same way.
3. **Secrets at load.** Decrypt in the loader callback and pass as `env`
   (as today); the secrets' versions stay part of the loader id so a change
   loads a fresh sandbox.
4. **Preview tokens, custom domains, turned-off apps via the cache.** The
   host → (company, app, env) resolution and "is it on / is the preview
   token valid" must come from the same cached record, not a D1 or DO call
   per request.
5. **Cost metering and a $20/month cap per company.** Count requests, CPU
   (`limits.cpuMs` stays per request) and database bytes per company/app in
   the batched counters; check the running total against the cap from the
   cached record and turn the app off when it is reached. Per-object DO
   analytics (see f) can be used to reconcile, not for real-time capping.
6. **Database size tiers.** Free 10 MB / paid 10 GB: enforce in the facet
   wrapper (as the current 50 MB guard does), reading the limit from the
   load-time env; read-only past the limit.
7. **Migration of existing databases.** Today's facets live inside CompanyDO;
   moving to AppHost needs a copy (export/import through the facet) per app
   database.

## Cost of this test

~564k HTTP requests from the client (budget: 3M). Storage: 1.25 GiB written
to one facet and deleted within minutes, plus 256 MiB kept in a second facet
(`stor:big:keep256`) for ~1.5 h so a storage snapshot could see it, then
deleted: ~1.5 GiB written in total (budget: 2 GB). ~152k rows written.

## Clean-up

The two workers are left deployed and idle. To delete them (and the DO
namespaces with them):

```
CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler delete -c prototypes/app-runtime/wrangler.json
CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler delete -c prototypes/app-runtime/baseline/wrangler.json
```

## Running it again

```
cd prototypes/app-runtime && npm install
CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler deploy -c wrangler.json
CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler deploy -c baseline/wrangler.json
export RUNTIME_URL=https://openpolsia-proto-runtime.<subdomain>.workers.dev
export BASELINE_URL=https://openpolsia-proto-baseline.<subdomain>.workers.dev
node bench/run.mjs suite      # a-d, ~550k requests
node bench/run.mjs cold
node bench/run.mjs limit10
node bench/same-worker.mjs
node bench/run.mjs storage 1.25
npx wrangler whoami && CLOUDFLARE_ACCOUNT_ID=<account> node bench/analytics.mjs query 2026-11-30T22:30:00Z
```
