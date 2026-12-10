# Queues for worker apps (built)

12 of the ~196 workers that move use Cloudflare Queues. A wrangler
`[[queues.producers]]` / `[[queues.consumers]]` pair runs here with zero
code changes, built the way KV namespaces are (app-runtime.ts
KV_STORE_JS): an internal Durable Object class per app (`__Queue`,
QUEUE_STORE_JS), one object per queue, spread over more objects (shards)
under load, an AppHost each, so requests, rows, storage, limits, the budget
and deletion are the app's like any of its objects. Tests: `npm run
check:app-queues` (scripts/app-queues-test.ts). Load test:
`prototypes/queue-bench`, retries and dead letters: `prototypes/queue-smoke`
(numbers below).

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
  3, max 100), `dead_letter_queue`, `retry_delay`, `max_concurrency` (1 to
  250 as on Cloudflare: the most objects the queue spreads over, at most
  32; default 8). A pull consumer (`type = "http_pull"`) isn't set up (a
  deploy note).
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

## Shards (auto-scaling)

Measured on production (December 2026, below), one queue object delivers
about 250 messages a second at batch 10 and 2,000 at batch 100 (one
delivery at a time, ~40 ms of bookkeeping per batch: the lease, its
`storage.sync()`, the deletes, the alarm), and takes ~16,000 sends a second
(the write rate, 3 rows per message). Cloudflare Queues does ~5,000 a
second per queue with up to 250 consumers. So a queue spreads:

1. Every queue starts at width 1: its first object (shard 0) is named by
   the queue, as before, so a queue stored before shards keeps its
   messages and works unchanged.
2. Shard 0 keeps the width (table `qmeta`) and says it in every answer to
   a send. Producers keep it 10 s per isolate (one send then asks shard 0
   again) and send each batch to a random shard below it: `jobs`,
   `jobs#1`, ... `jobs#<width-1>` (object names allow `#<n>` for this).
   A send a shard refuses before storing it (busy, the company's busy
   objects or object limit, the budget, the write rate) goes to shard 0.
   Once stored, nothing fails the send (an alarm that can't be set is
   logged and set by the next send or alarm), so a fallback never stores
   a message twice.
3. After each alarm a shard checks whether it is behind: 2 batches ready,
   or its oldest ready message waited 5 s past its batch timeout. Behind
   for longer than a second, it tells shard 0 (`grow`, at most every 5
   s) what it measured since: messages a second in and delivered, and its
   backlog. Shard 0 grows only when new messages came in (more objects
   only help new messages: a burst already stored drains where it is),
   and then straight to the width that inflow needs (r28): the queue
   takes the shard's inflow times the width, each object delivers the
   shard's rate, with 25% to spare and the shard's backlog drained within
   20 s (at least a quarter of an object's rate stays for new messages).
   At most every 10 s (what producers need to notice), up to
   `max_concurrency` (at most 32) or 8. A shard that measured nothing (an
   older runtime's) still doubles it. Each busy shard takes one of the
   company's 200 busy objects, so a jump keeps 50 of those free (the
   AppHost passes the count from its lease to the object with each
   call). Before r28 the width doubled every 10 s after a batch timeout
   behind, so a ramp's backlog stayed on the first shards (the curve
   below).
4. With no shard behind for 3 minutes, shard 0 halves the width (one step
   per 3 minutes). Shards past the width get no new messages once
   producers notice (10 s), deliver what they hold, and sit idle (an idle
   object costs nothing).
5. Each shard has its own messages, lease, retries, 4 days' retention and
   size limits; its dead letters go through the same send path to the
   dead-letter queue's shards. Logs name the shard: `queue jobs (shard 3):
   ...`; `batch.queue` stays the queue's name.
6. Shards are runtime r20: a version deployed before stays one object
   until it is deployed again or upgraded (opadmin.sh runtime-upgrade).
   An older runtime delivers only shard 0, so promoteApp and rollbackApp
   refuse to put a version on r19 or before live while a live queue
   spreads over more than one object (its width above 1, or changed in
   the last 10 s while producers may still use the old one) or any live
   shard past the first holds messages; every shard is checked and the
   refusal names them (deployApp always gives the current runtime).
7. Deleting the app deletes every shard (they are the app's objects in
   `app_object`, swept like any other). Backlog per shard: queryAppDb
   className `__Queue`, objectName `jobs`, `jobs#1`, ...; the width:
   `SELECT width FROM qmeta` on `jobs`.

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
- Throughput: per object, one delivery at a time and its write rate
  (ROWS_PER_SECOND 50,000: ~16,000 messages sent a second); up to 8
  objects per queue (shards; max_concurrency up to 32), and the company's
  200 objects busy at once (BUSY_OBJECTS_MAX) for all its apps, 50 of them
  kept free from queue growth.
- Subrequests: Cloudflare counts a sandbox object's outgoing calls over
  the instance's whole life, not per call or alarm (measured: the 1,001st,
  across any number of calls and alarms, throws "Too many subrequests by
  single Worker invocation" until the instance is replaced). A queue
  stalled there every ~900 batches (one call by the handler, one alarm set
  per 10 batches) for ~30 s, and its batch counted as a failed attempt.
  Now (r20) the object's answer says `spent` when its own code saw that
  error (not the app's log lines); the AppHost restarts it once no
  request, call, alarm or cron is in progress and it holds no WebSockets
  (hibernating or `ws.accept()`ed), and for a queue sets its alarm 2 s
  later (the object can't: setAlarm is a subrequest). The batch that ran
  out isn't an attempt when the instance had delivered before; in a fresh
  instance it is, so a handler that needs over 1,000 calls per batch
  reaches max_retries and the dead-letter queue. A spent queue object
  delivers nothing more until it restarts (its alarms return at once), so
  a restart that waits for idle never costs healthy messages attempts.
  Only RPC calls and alarms are watched, not fetch. From r28: a batch
  counted as failed (a fresh instance) comes back after `retry_delay`,
  else 2, 4, 8 ... s (at most 60), up to `max_retries`, then the
  dead-letter queue; a `waitUntil` that ran out fails its batch the same
  way (before, an exception line and the batch acked); and the queue's
  own calls (its next alarm, telling shard 0, a dead-letter send) out of
  subrequests are one clear log line (`queue jobs: this object made its
  1,000 subrequests ... while setting its next alarm; it restarts in a
  moment and goes on`), not `EXCEPTION alarm: ... Too many subrequests`
  and Cloudflare's alarm retry. Dead letters it couldn't send go straight
  to the dead-letter queue after the restart, not to the handler again.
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
messages sent and consumed (measured: $0.79 for ~245,000 messages, about
3.3 rows written each), versus Cloudflare's $1.20 (3 ops): more per
message, but no new metric, the same budget stop, and no per-account queue
to create or clean up. Batching rows (one row per `sendBatch`) would bring
it closer to Cloudflare's price if that matters.

## Left

- q10 at 2,000/s on production (r28, below): 8 objects deliver ~1,700-1,800
  a second there, so the queue falls behind by ~200 a second for the whole
  run and that backlog is the p95, not the ramp. Past 8 objects takes
  `max_concurrency`; a default of 8 is Cloudflare-like but low for batch 10
  at this rate. q10s and q100 not yet re-measured on r28.
- A partial batch waits its full `max_batch_timeout`, also as the tail of a
  backlog just drained (a moved worker with batch 6 / 30 s: requests up to
  ~32 s, 1.5-9 s on Cloudflare, whose docs don't say what it does there).
- A queue shared by two apps (needs service bindings, below).
- A view of a queue's backlog in the dashboard. Today queryAppDb reads it
  (className "__Queue", objectName the queue: `SELECT COUNT(*) FROM msg`;
  deployApp's note says so); appLogs and appUsage show deliveries and cost.

## Workers with queues (9 December 2026)

Of the 14 that used them: 6 moved (their queues run here), 5 retired, 2 stay
on Cloudflare for other reasons (minutes of CPU per alarm; Node built-ins).
None waits on queues; one consuming another app's queue would wait for
service bindings.

## Retry and dead-letter smoke test (production, 9 December 2026)

`prototypes/queue-smoke/run.sh`: one message per kind, `max_retries = 2`,
`retry_delay = 2`, batch 10 / 1 s, `dead_letter_queue = "smoke-dlq"` with
its own consumer. All as on Cloudflare:

| kind | handler does | deliveries (attempts) | dead-letter queue |
|---|---|---|---|
| ok | `ack()` | 1 | - |
| once | `retry()` on attempt 1 | 1, 2 (+3.7 s) | - |
| delay | `retry({ delaySeconds: 4 })` on attempt 1 | 1, 2 (+5.7 s) | - |
| fail | `retry()` always | 1, 2, 3 (~3 s apart) | once, attempts 1, first timestamp kept |
| throw | nothing; the handler throws | 1, 2, 3 | once, attempts 1 |

The acks in a batch whose handler threw stood; a "v8" Date body came back a
Date. appLogs: one exception per throw, then `queue smoke: 2 message(s)
failed 3 time(s) (max_retries 2) and went to the dead-letter queue
smoke-dlq.`

## Growth to the inflow (r28, simulated, 10 December 2026)

`node scripts/check.mjs queue-sim` runs prototypes/queue-bench's load on
a runtime's real queue code in Node (scripts/app-fakes.ts), with virtual
time: each shard delivers one batch at a time and is busy 36.7 ms + 0.133
ms a message + the handler's time per batch (one object: ~260/s at batch
10, ~2,000/s at batch 100, ~110/s with the 50 ms handler, as measured on
production). `OP_RUNTIME=r27` is the runtime before. Same load, sends
every 50 ms:

| run | r27 p50 / p95 / p99 | r27 width 8 at | r27 drain after sends (10 s steps) | r28 p50 / p95 / p99 | r28 width 8 at | r28 drain |
|---|---|---|---|---|---|---|
| q10s, 500/s for 120 s | 0.4 / 29 / 36 s | 30 s | 10 s | 0.2 / 1.0 / 7.4 s | 3 s | 10 s |
| q10, 2,000/s for 60 s | 13 / 71 / 74 s | 30 s | 80 s | 1.9 / 8.8 / 10.8 s | 2 s | 10 s |
| q100, 3,000/s for 60 s | 0.1 / 0.4 / 0.9 s | (2) | 10 s | 0.1 / 0.3 / 1.0 s | (2) | 10 s |

The r27 simulation is close to production's curve below (q10: width 2,
4, 8 at 10, 20, 30 s, 330 / 658 / 1,213 delivered a second there vs 260 /
716 / 1,176 on production; p95 71 s vs 112 s), lower in the tail
(production restarts objects for subrequests, starts them cold). With r28
the queue is at 8 a second or two after the first shard is behind; what
shard 0 stored meanwhile (~5,000 at q10, 2,000/s, where 8 objects only
just keep up) is the rest of the tail.

Production, 10 December, q10 at 2,000/s for 60 s, 0 refused, $0.42 each:

| runtime (app) | width 8 at | delivered a second at 10 / 20 / 30 s | p50 / p95 / p99 | drain after the sends |
|---|---|---|---|---|
| r27 (qcurve4) | 30 s (2, 4, 8 at 10, 20, 30 s) | 185 / 525 / 973 | 24 / 136 / 149 s | ~146 s |
| r28 (qcurve5) | by 10 s (the first sample) | 624 / 1,700 / 1,803 | 3.3 / 70 / 70 s | ~70 s |

On r28 the ramp is gone; the tail is the steady shortfall above (8
objects deliver less than the 2,000 sent there). The bench's latency
histogram has 10% buckets, so p95 and p99 fall in one (~70 s).

r29 fixes two things r28's review found: the backlog a shard reports is
its ready messages (counted up to where more changes nothing, at most
100,000 rows), not the span of its seqs (one message delayed an hour
made it hundreds of thousands, and the queue ~5x too wide); and a
handler's own error next to a `waitUntil` out of subrequests now logs
both and marks the object spent (on r28 neither, so the next batch ran
in an object with no calls left).

## Shard curve (production, 9 December 2026)

`prototypes/queue-bench/run.sh`, delivered a second over the last 10 s and
the width:

| t (s) | q10s 500/s | q10 2,000/s | q100 3,000/s |
|---|---|---|---|
| 10 | 92 (2) | 260 (2) | 2,640 (2) |
| 20 | 195 (4) | 716 (4) | 2,920 (4) |
| 30 | 318 (8) | 1,176 (8) | 3,140 (4) |
| 40 | 414 (8) | 1,850 (8) | 3,000 (4) |
| 50-60 | 454-560 (8) | 1,918-2,061 (8) | 3,000 (4) |
| after sends stop | ~110/s for 80 s | ~300/s for 110 s | drained |

| run | sent | refused | p50 / p95 / p99 | twice | cost |
|---|---|---|---|---|---|
| q10s (batch 10 / 5 s, 50 ms handler), 500/s for 120 s | 60,000 | 0 | 2.0 s / 77 s / 84 s | 0 | $0.21 |
| q10 (batch 10 / 5 s, empty), 2,000/s for 60 s | 120,000 | 0 | 14 s / 112 s / 112 s | 30 | $0.42 |
| q100 (batch 100 / 1 s, empty), 3,000/s for 60 s | 180,000 | 0 | 0.14 s / 1.9 s / 2.5 s | 0 | $0.55 |

- The width doubles every ~10 s: 1 to 8 in 30 s; then delivery keeps up
  with the sends (8 objects: 8x one object's rate).
- The p95 is the ramp: messages stored on shards 0-3 before the width was 8
  stay there and drain at one object's rate each (Left, above). At batch
  100 one object nearly keeps up, so there's no tail.
- ~3 restarts per run for subrequests (every ~1,000 calls per object), no
  attempts counted for them.
- 30 delivered twice in the q10 run (3 batches of 10; cause not found), 0
  in the others: at-least-once, as on Cloudflare.
- (Not measured: the width shrinks at the next send or alarm after 3 idle
  minutes, one halving per 3 minutes.)
- About $3.5 per million messages, as before.

## Load test (production, 8 December 2026, before shards)

`prototypes/queue-bench`: an app with four queues; `/send` sends n
messages with `sendBatch` of 100 (p at once) from inside one request, the
consumer records per-second counts and latency (enqueue time in the body
to the handler's start) in a Durable Object; the handler is empty or waits
50 ms, and records each batch with one call. "100k" ran as 8-10 parallel
requests; past ~16,000 sends a second the object refuses ("writes too
fast"), so 54-78% of those arrived.

| batch / timeout, handler | sent | send rate /s | delivery /s (steady) | p50 / p95 latency | trouble |
|---|---|---|---|---|---|
| 10 / 5 s, empty | 10k | 5,400 | 250 (118 overall) | 22 s / 84 s | stalled at 908 batches (subrequests), 10 delivered twice |
| 10 / 5 s, empty | 77.6k of 100k | 15,500 | 250 (130 overall) | 320 s / 567 s | 22.4k sends refused; ~8 stalls; 20 twice |
| 10 / 5 s, 50 ms | 10k | 4,800 | 100 (72 overall) | 52 s / 136 s | one stall |
| 100 / 1 s, empty | 10k | 12,100 | 2,000 | 3.6 s / 5.8 s | none |
| 100 / 1 s, empty | 70.9k of 100k | 13,500 | 2,000 (1,830) | 22 s / 36 s | 29.1k sends refused |
| 100 / 1 s, 50 ms | 10k | 5,000 | 1,000 | 6.4 s / 10.4 s | none |
| 100 / 1 s, 50 ms | 54.1k of 100k | 15,000 | 1,000 | 27 s / 52 s | 45.9k sends refused |

Cost: $0.79 of app usage for the whole run (793k rows written). Latency is
the backlog's drain time: one object delivers one batch at a time.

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
