# Queues for worker apps (built)

12 of the ~196 workers that move use Cloudflare Queues. A wrangler
`[[queues.producers]]` / `[[queues.consumers]]` pair runs here with zero
code changes, built the way KV namespaces are (app-runtime.ts
KV_STORE_JS): an internal Durable Object class per app (`__Queue`,
QUEUE_STORE_JS), one object per queue, an AppHost each, so requests, rows,
storage, limits, the budget and deletion are the app's like any of its
objects. Tests: `npm run check:app-queues` (scripts/app-queues-test.ts).

## What the app sees

- Producer: `env.JOBS.send(body, { contentType, delaySeconds })` and
  `env.JOBS.sendBatch([{ body, contentType, delaySeconds }], { delaySeconds })`.
  contentType "v8" (the default), "json", "text" or "bytes", as on
  Cloudflare. A producer's `delivery_delay` is its default delay.
- Consumer: `export default { async queue(batch, env, ctx) { ... } }` (also a
  method `queue(batch)` of a WorkerEntrypoint default export) with
  `batch.queue`, `batch.messages[]` (`id`, `timestamp`, `body`, `attempts`,
  `ack()`, `retry({ delaySeconds })`), `batch.ackAll()`, `batch.retryAll()`,
  and the app's normal env; `ctx.waitUntil` work is awaited.
- Settings from `[[queues.consumers]]`: `max_batch_size` (default 10, max
  100), `max_batch_timeout` (default 5 s, max 60 s), `max_retries` (default
  3, max 100), `dead_letter_queue`, `retry_delay`, `max_concurrency` (taken
  as 1: one delivery at a time per queue). A pull consumer
  (`type = "http_pull"`) isn't set up (a deploy note).
- deployApp lists each producer under `config.env` and each consumer's
  settings under `config.queues`.

## How it runs

1. `send`/`sendBatch` checks the limits in the producer's sandbox, then is an
   RPC to the queue's object (env.__OBJECTS, like KV): one INSERT per
   message into `msg (seq, id, body, type, enqueued_at, visible_at,
   attempts)` (attempts = failed deliveries so far), then the object's
   alarm is set (through the AppHost: facets can't set their own) for when
   a batch is due: at once when `max_batch_size` messages are ready, else
   `max_batch_timeout` after the first ready one, and in any case when the
   oldest message turns 4 days old. The object keeps the time it set in
   memory and only sets an earlier one (each set is a request).
2. The alarm writes the batch's seqs into a one-row `lease` table (and waits
   for `storage.sync()`, so the lease is durable before any app code runs)
   and calls the app's queue handler inside the same sandbox (the wrapper exports the
   queue class next to `user.default`) with the object's env. Up to 10
   batches (or 30 s) per alarm, then the next alarm.
3. After the handler: each message's own `ack()`/`retry()` wins (the first
   call), then `ackAll()`/`retryAll()`, then the outcome: returning acks the
   rest, a throw retries the rest (as on Cloudflare). Acked messages are
   deleted; retried ones get `attempts + 1` and `visible_at = now + delay`
   (`retry`'s delaySeconds, else `retryAll`'s, else `retry_delay`). A
   message that failed `max_retries + 1` times goes to the
   `dead_letter_queue` (an RPC `send` to that queue's object, attempts from
   0, its first `enqueued_at` kept, so the 4 days count from the first
   send; when it can't take them they wait 5 minutes) or is dropped, with a
   log line in appLogs either way. The handler's throw and a failed
   `waitUntil` are logged as exceptions.
   Dead-letter queues that go round in a circle (a → b → a, or longer) are
   refused at deploy: messages would pass round for ever, each delivery
   billed.
   The handler with its `waitUntil` work gets 5 minutes
   (QUEUE_LIMITS.handlerMs; Cloudflare allows 15 minutes of wall time, but
   an alarm here also does up to 30 s of other batches and must end within
   the alarm's own 15). Past that the batch counts as a failed attempt:
   what was acked before stays acked, the rest is retried, later
   `ack()`/`retry()` calls do nothing, and appLogs says so. An alarm that
   comes while a delivery still runs sets the alarm again a minute later
   (QUEUE_LIMITS.busyRetryMs).
4. A lease that is still there when the next alarm starts (the object was
   restarted mid-delivery: a deploy, the budget stop, an eviction) counts as
   a failed attempt for those messages.
5. A queue whose code has no handler logs that and tries again hourly; a
   message older than 4 days is deleted with a log line.

Producer and consumer are in the same app. A queue produced by one app and
consumed by another is the service-binding problem (below): deploy says
"no consumer here" / "nothing in this app sends to it" as notes, and the
messages wait (4 days).

## Where this differs from the proposal, and why

- **No handler is a note, not a refusal.** The static check
  (`hasQueueHandler`) can miss a framework's handler, as with wrangler's
  cron triggers; refusing would block a zero-change move. The queue logs it
  and messages wait.
- **One lease row per batch instead of marking each message in flight.**
  Same crash safety, but 2 rows written per message (insert, delete) plus 2
  per batch, instead of 3 per message.
- **The delivery's own writes are unguarded (but counted).** Sends are
  guarded like any write (refused while the company's objects are full,
  read-only or moving), but the lease, deletes and retries use the raw
  storage, so a full company can still drain its queues. Rows are counted
  through the same cursor tracking (`__trackCursor`).
- **"v8" is tagged JSON, not V8's serializer** (the sandbox has none): what
  structured clone keeps (Date, Map, Set, BigInt, undefined, NaN, bytes,
  RegExp, Error) comes back as sent; a class instance arrives as a plain
  object (as structured clone does); a body that refers to itself or holds
  a function is refused with a clear error.
- **A retried message is batched again** once it is visible (it waits
  `max_batch_timeout` unless the batch fills), like a new one.
- **Limits in bytes are 128,000 and 256,000** (Cloudflare's "128 KB" and
  "256 KB"), measured on the stored form.

## Limits (Cloudflare's, https://developers.cloudflare.com/queues/platform/limits/)

- Message 128 KB; `sendBatch` 100 messages and 256 KB; batch size 100;
  a message is kept 4 days (then deleted, with a log line); delay up to 12
  hours; 20 queues per app (QUEUE_LIMITS.perApp; dead-letter queues
  count); each queue is one of the company's objects (APP_OBJECT_LIMITS:
  10,000 on the paid plan, none besides App "main" on the free plan, where
  worker apps don't run anyway).
- Throughput: one object per queue (~1,000 requests a second) and its write
  rate (ROWS_PER_SECOND); one delivery at a time per queue.
- Backlog: a queue's object is limited like any object (10 GB), and while
  the company's objects are full sends throw (deliveries go on). A queue
  object over the soft limit still runs its alarm (other objects' alarms
  pause then): delivering and expiring is what shrinks it.
- Paused like the app's other alarms: app turned off or the monthly budget
  reached (back an hour later), a move in progress (after it).

## Metering (usage.ts, cost + 10% as all apps' usage)

Cloudflare bills Queues $0.40 per million operations (64 KB each: a write,
a read, a delete). Here the cost is what the object really costs us, as
for KV: a send is one object request ($0.15/M) and two rows written (the
row and its index, $1.00/M each), a delivered message one row read and two
rows deleted, plus per batch the alarm (a request), its lease row and the
alarm set, and the object's busy time and storage, all counted by the
existing AppHost and wrapper meters. The consumer's run counts as the
alarm's request plus the handler's own work. So about $4 per million
messages sent and consumed, versus Cloudflare's $1.20 (3 ops): more per
message, but no new metric, the same budget stop, and no per-account queue
to create or clean up. Batching rows (one row per `sendBatch`) would bring
it closer to Cloudflare's price if that matters.

## Left

- A live smoke test on a moved worker (TODO.md).
- A queue shared by two apps (needs service bindings, below).
- A view of a queue's backlog in the dashboard. Today queryAppDb reads it
  (className "__Queue", objectName the queue: `SELECT COUNT(*) FROM msg`;
  deployApp's note says so); appLogs and appUsage show deliveries and cost.

## Service bindings (3 workers)

`[[services]] binding = "AUTH" service = "auth-worker"` to another app of
the same company: env.AUTH would be a Fetcher whose fetch() goes to that
app's live version (the company DO already serves any of its apps:
`serve(name, "production", request)`), and RPC methods to its
WorkerEntrypoint by `getEntrypoint()` of the other app's sandbox. Needs a
binding entrypoint (props: company, from-app, to-app) that the company DO
checks, request metering on the callee, and a loop guard (a depth header).
About 1 day for fetch() only; RPC to a named entrypoint another day. The
same binding would let one app send to another app's queue.
