# What a Durable Object facet can do (checked on Cloudflare)

For phase 2 of the app runtime (`src/app-host.ts`): each AppHost Durable
Object holds one facet running a founder's class. Checked on 2026-12-01
with `openpolsia-proto-facets` (this folder; one parent DO `Host` per name,
holding one facet of a class loaded with the Worker Loader) and
`node check.mjs <url>` (raw output: `results.json`).

| What | Result |
|---|---|
| In-memory state across requests | Works (`mem` 1, then 2 in the same facet) |
| `ctx.blockConcurrencyWhile` in the constructor | Works (`boot` counted once) |
| Storage KV API (`get`/`put`/`list`) next to SQL | Works; a `Date` inside a stored object comes back as a `Date` |
| Several classes from one module (`getDurableObjectClass("App")`, `("Room")`) | Works |
| RPC methods on the facet stub from the parent (`facet.hello()`, `facet.count()`) | Works, with the facet's state |
| Native alarms in a facet (`ctx.storage.setAlarm`) | **Not available**: `Error: Facets currently cannot set alarms.` |
| Parent's alarm calling the facet's `alarm()` by RPC | Refused: `'alarm' is a reserved method and cannot be called over RPC` |
| Parent's alarm calling an ordinary facet method that runs `this.alarm(info)` | **Works**. When the parent's `alarm()` throws, Cloudflare retries it with `retryCount`/`isRetry` (seen: 3 runs, `retryCount: 2`), so forwarding keeps Cloudflare's retry behaviour |
| WebSocket in the facet, `server.accept()` (no hibernation), upgrade passed through the parent's `fetch` | Works (messages echoed, state kept) |
| WebSocket Hibernation API in the facet (`ctx.acceptWebSocket`, `webSocketMessage`) through the parent | Works, also for a message sent after 15 s idle; `getWebSockets()` counts them |
| (`AlarmInvocationInfo` can't be stored or sent as it is) | Copy `retryCount`/`isRetry` into a plain object |
| `ctx.facets.abort(name)` while a client holds a WebSocket the facet accepted with the Hibernation API (`ws-abort.mjs`, run twice) | **Closes it**: the client gets an error and close code 1006 right away (the second run saw the close even before the abort's HTTP answer came back); a message sent afterwards reaches nothing; `getWebSockets()` in the restarted facet is 0 |
| The parent's `ctx.storage.sql.databaseSize` while its facet's database grows (route `/sizes`, 3 MB per call, run twice; checked 2026-12-01 for phase 3's metering) | **Doesn't include the facet's database**: the parent stayed at 12,288 bytes while the facet went to 3,022,848, then 6,029,312. An AppHost can't measure its object's size outside the app's sandbox; only Cloudflare's own analytics can (reconciliation) |
| `ctx.facets.delete(name)`, then the same facet name opened again (same request, and a later one) | **Wiped**: no tables, no keys (only what the new instance's constructor wrote), database 12 KB instead of 16 KB; writing again works. Checked a second time on 2026-12-01 (route `/wipe`, `/count-later`) |
| The parent idle past its eviction while the facet still has work (`ctx.waitUntil`, an RPC answer not disposed), then `facets.get(name)` with another class (seen through an AppHost, 2027-01-01) | **The facet outlives its parent**, and the next call fails once: an `Error` without a message; the call after it gets the new class. In workerd (Miniflare's `unsafeEvictDurableObject`) the old class answers instead. After `facets.abort(name)` the new class runs at once; aborting a facet that doesn't run is harmless (workerd) |

What this means for the runtime:
- A database move aborts the old facet before it copies, which closes its
  hibernated WebSockets; the "frozen" flag the move writes into the facet
  first (app-runtime.ts) also refuses anything a socket or a call could
  still bring in.
- An AppHost keeps which sandbox its facet was started from in its storage
  (`host_started`), not only in memory: after an eviction it stops a facet
  that runs other code before it starts the new one.
- An AppHost can wipe its object with `facets.delete` (an app deleted and
  made again under the same name starts empty). If the delete throws, the
  AppHost keeps its old identity and refuses the new one.
- Alarms are forwarded: the wrapper replaces `ctx.storage.setAlarm`,
  `getAlarm` and `deleteAlarm` in the facet with calls to its AppHost,
  which sets its own alarm and, when it fires, calls the wrapper's
  `__openpolsiaAlarm(info)`, which runs the class's `alarm(info)`. An error
  is thrown again in the AppHost's `alarm()`, so Cloudflare retries it.
- WebSockets (with or without hibernation) are passed through unchanged.
- A WebSocket without hibernation keeps the object (and its AppHost) in
  memory, billed as duration, for as long as it is open; with hibernation
  it doesn't. Alarms wake the object. Phase 3 has to meter both.

The worker was deleted after the check (`npx wrangler delete -c prototypes/facet-check/wrangler.json`).
