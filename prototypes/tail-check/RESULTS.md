# Real CPU time of Worker Loader sandboxes (checked on Cloudflare)

For phase 3 of the app runtime (metering, `src/usage.ts`): can OpenPolsia
read the real CPU time of each invocation of an app's sandbox, from outside
the sandbox? Checked on 2026-12-01 with `openpolsia-proto-tails` (this
folder, deployed, run and deleted again): the sandbox is loaded with
`tails: [ctx.exports.Tail({ props })]` in its WorkerCode, and the `Tail`
entrypoint stores what each trace says.

| Invocation | Wall time seen by the caller | Trace: `cpuTime` / `wallTime` (ms) |
|---|---|---|
| Stateless fetch, no work | 22 | 0 / 0 |
| Stateless fetch, a CPU loop | 942 | **895** / 917 |
| Stateless fetch, waits 1.5 s (`setTimeout`) | 1507 | **0** / 1500 |
| The same loop again | 898 | 878 / 881 |
| The same code as a Durable Object facet (class App of a parent DO), the loop | 733 | **699** / 701 (`entrypoint: "App"`, `durableObjectId` set) |
| The facet, waiting 1.5 s | 1192 | 0 / 1171 |

- `tails` is accepted for dynamic workers (the type is in
  `@cloudflare/workers-types`: `WorkerLoaderWorkerCode.tails`). The tail
  binding must be called with options: `ctx.exports.Tail({ props })`;
  `ctx.exports.Tail()` throws "parameter 1 is not of type 'Options'".
- Each invocation's trace carries its real `cpuTime` (and `wallTime`),
  for stateless fetches and for facets. Waiting is 0 CPU.
- The tail's props arrive in the tail (`this.ctx.props`: `{ company,
  app }` seen), so each trace is charged to the right company and app;
  the sandbox's own code can't change them.
- Traces arrive after the invocation (here within a few seconds).

What this means for the runtime: the edge loads every stateless sandbox
with a tail (`AppTail`, app-runtime's sandbox code), which charges each
invocation's real `cpuTime` to its company and app (sent to the company
DO in the usage batches). Durable Object facets aren't billed for CPU by
Cloudflare (duration instead), so their traces aren't charged as CPU.
