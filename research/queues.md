# Queues for worker apps (proposal, not built)

12 of the ~196 workers that move use Cloudflare Queues. This is how a
wrangler `[[queues.producers]]` / `[[queues.consumers]]` pair would run here
with zero code changes, built the way KV namespaces are (app-runtime.ts
KV_STORE_JS): an internal Durable Object class per app, one object per
queue, an AppHost each, so requests, rows, storage, limits, the budget and
deletion are the app's like any of its objects.

## What the app sees

- Producer: `env.JOBS.send(body, { contentType, delaySeconds })` and
  `env.JOBS.sendBatch([{ body, contentType, delaySeconds }], { delaySeconds })`.
  The body is structured-cloned (contentType "v8", the default) or kept as
  "json", "text" or "bytes", as on Cloudflare.
- Consumer: `export default { async queue(batch, env, ctx) { ... } }` with
  `batch.queue`, `batch.messages[]` (`id`, `timestamp`, `body`, `attempts`,
  `ack()`, `retry({ delaySeconds })`), `batch.ackAll()`, `batch.retryAll()`.
- Settings from `[[queues.consumers]]`: `max_batch_size` (default 10, max
  100), `max_batch_timeout` (default 5 s, max 60 s), `max_retries` (default
  3, max 100), `dead_letter_queue`, `retry_delay`, `max_concurrency` (taken
  as 1 here: one delivery at a time per queue).

## How it runs

1. `send`/`sendBatch` is an RPC to the queue's object (class `__Queue`,
   object named by the queue name): one INSERT per message into
   `msg (id, body BLOB, content_type, enqueued_at, visible_at, attempts)`,
   then the object's alarm is set to the earliest `visible_at` (or
   `max_batch_timeout` from the first waiting message, or at once when
   `max_batch_size` messages wait). Alarms go through the AppHost as they
   do for app objects (facets can't set their own).
2. The alarm takes up to `max_batch_size` visible messages, marks them
   in flight (`visible_at = now + 15 min`, the consumer's wall limit) and
   calls the app's `queue()` handler inside the same sandbox: the wrapper
   exports the queue class next to `user.default`, so the facet calls
   `user.default.queue(batch, env, ctx)` with the app's normal env and a
   `waitUntil` that is awaited (as SCHEDULED_JS does for crons).
3. After the handler: acked messages (explicit `ack()`, or all of them when
   it returned without throwing and nothing was retried) are deleted;
   retried ones get `attempts + 1` and `visible_at = now + delay`; a throw
   retries the whole batch. Past `max_retries`, a message goes to the
   `dead_letter_queue` object (an INSERT there) or is dropped, with a log
   line in appLogs either way.
4. Then the alarm is set again for what is left.

Consumers only for queues of the same app. A queue another worker produces
to is the service-binding problem (below); until then deploy names it.

## Limits (Cloudflare's, https://developers.cloudflare.com/queues/platform/limits/)

- Message 128 KB; `sendBatch` 100 messages and 256 KB; batch size 100;
  a message is kept 4 days (then dropped, with a log line); 5,000 messages
  a second per queue (the object's own write rate, ROWS_PER_SECOND, is the
  guard here); delay up to 12 hours; 10,000 queues per account (here: the
  company's object limit, APP_OBJECT_LIMITS).
- Backlog: a queue's object is limited like any object (10 GB), and while
  the company's objects are full only deletes work (sends throw).

## Metering (usage.ts, cost + 10% as all apps' usage)

Cloudflare bills Queues $0.40 per million operations (64 KB each: a write,
a read, a delete). Here the cost is what the object really costs us, as
for KV: a send is one object request ($0.15/M) and one row written
($1.00/M), a delivered message one row read and one row deleted (written),
plus the object's busy time and storage, all counted by the existing
AppHost and wrapper meters. The consumer's run counts as a Durable Object
request (the alarm) plus the handler's own work. So about $2.15 per million
messages sent and consumed in rows, versus Cloudflare's $1.20 (3 ops): more
per message, but no new metric, the same budget stop, and no per-account
queue to create or clean up. Batching rows (one row per `sendBatch`) would
bring it under Cloudflare's price if that matters.

## What it takes

- app-config.ts: parse `queues.producers` (binding, queue) and
  `queues.consumers` (queue, settings); deploy refuses a consumer without a
  `queue` handler (static check, like crons) and names queues produced or
  consumed elsewhere.
- app-runtime.ts: `QUEUE_STORE_JS` (the class above, ~150 lines) and
  `QUEUE_CLIENT_JS` (send, sendBatch, the content types, ~60 lines); the
  batch object with ack/retry (~50 lines).
- apps.ts: the class in metaOf's classes when a queue is bound; the
  dashboard/appLogs lines for retries and the dead-letter queue.
- Tests (app-bindings-test.ts): send and consume, batching by size and
  timeout, ack/retry/retryAll, max_retries to a dead-letter queue, delays,
  limits, a full database.

Estimate: 1.5 to 2 days with tests and a live smoke test.

## Service bindings (3 workers)

`[[services]] binding = "AUTH" service = "auth-worker"` to another app of
the same company: env.AUTH would be a Fetcher whose fetch() goes to that
app's live version (the company DO already serves any of its apps:
`serve(name, "production", request)`), and RPC methods to its
WorkerEntrypoint by `getEntrypoint()` of the other app's sandbox. Needs a
binding entrypoint (props: company, from-app, to-app) that the company DO
checks, request metering on the callee, and a loop guard (a depth header).
About 1 day for fetch() only; RPC to a named entrypoint another day.
