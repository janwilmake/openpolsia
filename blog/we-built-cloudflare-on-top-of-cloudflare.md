---
title: We built Cloudflare on top of Cloudflare
date: 2026-12-12
author: Jan Wilmake
summary: Firmkit runs other people's Workers inside one Worker. Every app is a sandbox loaded at runtime, every database a Durable Object we own. How it works, what broke, why the first visit was slow, and 25 hostnames moved in one night.
---

Firmkit runs other people's Cloudflare Workers inside one Cloudflare Worker. Each app is a sandbox loaded at runtime. Each database is a Durable Object we own.

On 8 December we moved 25 of my own hostnames onto it, one at a time, with a request every few seconds. **23 didn't drop a single request.** Once it's running, a sandboxed app is within about 1 ms of a plain Worker. [Starting it](#the-first-visit-was-slow) is the hard part.

How it works, what broke, and the numbers. [All open source](https://github.com/janwilmake/openpolsia).

## Isn't this just a wrapper?

Yes, and that's the point. Underneath are Cloudflare's primitives, unchanged, with all their capabilities. On top is a different product for a different customer.

Our customer is a founder with no Cloudflare account, no keys and no wrangler, working through their AI. They say "start a company for my idea", and minutes later there's a website, an app with a database, email, payments and a domain.

{{diagram:same-engine}}

The wrapper is where the product lives:

- **The tenant is a company.** One MCP connector, zero accounts, zero API keys. A company can be handed over with its apps, data and domains.
- **Everything is included.** Email, Stripe payments, domains, AI, cookie-free analytics, crons and files come with every app.
- **Money and posts wait for a human.** The AI can build anything, but it can't spend or post on its own.
- **A wallet per company.** Cloudflare's list prices, plus 10% above what's included, with a budget stop.
- **Safety nets.** A preview, a rollback and a 7-day trash.
- **A way in.** Existing Workers move in with `firmkit-move`.

**What we give up:** Cloudflare's limits plus ours, and Cloudflare's outages. We also rebuild from smaller parts what Cloudflare does natively, which is most of this post.

## Three pieces, one sentence each

- **Durable Object:** a tiny server with its own SQLite. It lives in one place in the world, so it's consistent without locks and nearly free when idle.
- **Worker Loader:** starts a sandboxed Worker from code handed to it at runtime, with only the bindings you give it.
- **Facet:** a Durable Object inside another one: a class from a loaded Worker, with its own SQLite.

Plus R2, D1 and Cloudflare for SaaS.

## Version one hit a ceiling

Version one sent every request through the company's one Durable Object. It was simple, correct and too slow.

{{diagram:before-after}}

1. **600–750 req/s for a whole company.** The median was 81 ms with 50 clients and 242 ms with 200.
2. **The 11th busy sandbox fails at once.** An object runs at most 10 distinct loaded Workers at a time. The 11th gets a 503, `Dynamic worker concurrency limit exceeded`, with no queueing.

## The shape now

{{diagram:whole-picture}}

**Stateless apps answer at the edge.** The Worker that receives a request loads the app's sandbox right there, using a cached **record** (the version, files, plan and limits) under a SHA-256 stamp:

| Record age | What happens |
|---|---|
| under 2 s | used as is |
| 2–10 s | used, while a background check asks "still this stamp?" |
| 10–60 s | waits at most 0.25 s for the check (1.5 s for an app with a database), then used anyway |
| older, or none | waits up to 10 s; only then a 503 |

A deploy, rollback or new secret reaches every visitor in about 2 seconds. Usage, logs and CPU time go back in batches after the response ([app-edge.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-edge.ts)).

**Apps with a database run as Durable Objects.** Each object of an app (`App "main"`, `Room "room-42"`) is an **AppHost** of ours, holding one facet: the app's own class.

## An AppHost and its one facet

{{diagram:apphost}}

The AppHost, named `company:app:env:class:name`, loads the app's code and starts its class as a facet:

```ts
// app-host.ts (trimmed): start the object's one facet from the app's sandbox
const worker = this.bindings.LOADER.get(spec.loaderId, () => withBindings(code, bindings));
// A running facet keeps the class it started with:
// restart it when the app's code or settings changed
if (this.startedFrom !== null && this.startedFrom !== spec.loaderId) {
  facets.abort("obj", new Error("This app's code or settings changed."));
}
this.startedFrom = spec.loaderId;
return facets.get("obj", () => ({ class: worker.getDurableObjectClass(spec.cls) }));
```
<span class="code-src">Source: <a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-host.ts">src/capabilities/hosting/app-host.ts</a></span>

`loaderId` covers the code, the plan, the runtime and the secrets, so a deploy or a new secret restarts the facet. Only our code can reach an AppHost, and each one refuses requests for any other company.

One database handles **1,100–1,200 requests a second**. Overload shows up as waiting, not errors (we tried 400 in flight). A hundred databases scaled linearly until our laptop ran out.

### What facets taught us

Memory, `blockConcurrencyWhile`, KV next to SQL, RPC and hibernating WebSockets all work ([facet-check](https://github.com/janwilmake/openpolsia/blob/main/prototypes/facet-check/RESULTS.md)). Three things surprised us:

**1. Facets can't set alarms.** So the AppHost sets its own alarm and calls the app's `alarm(info)` with the retry count:

```js
// In the sandbox (app-runtime.ts): the app's alarm calls go to its AppHost
__put(s, "setAlarm", (time) => alarm("set", time));
__put(s, "getAlarm", () => alarm("get"));
__put(s, "deleteAlarm", () => alarm("delete"));
```
<span class="code-src">Source: <a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts">src/capabilities/hosting/app-runtime.ts</a></span>

**2. A facet's subrequest budget lasts its whole life.** Its 1,001st outgoing call throws `Too many subrequests by single Worker invocation`, counted across any number of requests. A busy queue stalled about every 900 batches. Now a spent facet restarts once it's idle, unless it holds WebSockets.

**3. The parent can't see the child's size.** A facet held 1.25 GiB while its parent reported 4,096 bytes. So the wrapper reports the size, and a daily check verifies it.

## Everything is a Durable Object

A Worker repo deploys as it is, with its crons, queues, KV and D1. Each of those turned out to be a Durable Object with a table and an alarm.

{{diagram:do-table}}

- **App database:** one object per database, in its own [AppHost](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-host.ts).
- **[KV](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts):** one object per namespace, a row per key, in under 300 lines.
- **How KV works inside:** `list({prefix})` is a key-range scan, expiry is a column, and values over 1 MB span rows, since a row holds 2 MB. With one copy, reads see writes at once, but every read travels to that object.
- **Queues:** one object per queue, about 600 lines with shards. The alarm writes a lease before it runs the app's `queue()`, so a restart counts as a failed attempt, not a lost message. Retries, delays, dead letters and 4 days of retention all work.
- **[Crons](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-crons.ts):** the company's alarm hands each due run to a [runner object](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-cron-runner.ts). A run gets up to 15 minutes, with up to 3 overlapping and 1,000 crons per company. Missed runs don't pile up.
- **Facet alarms:** forwarded by the AppHost, and queue alarms too.
- **[D1](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts):** D1's API on one object's SQLite per binding.
- **How we test D1:** a [workerd test](https://github.com/janwilmake/openpolsia/blob/main/scripts/d1-workerd-test.ts) runs 52 steps on our D1 and on Miniflare's real D1 and needs the same results, types, `changes`, `last_row_id` and errors. A real D1 imported through the move kit [comes back row for row](https://github.com/janwilmake/openpolsia/blob/main/scripts/app-d1-test.ts). There are no read replicas [yet](https://github.com/janwilmake/openpolsia/blob/main/research/d1-replicas.md).
- **The company:** one object holds its apps, documents, email, tasks, trash, usage and analytics, and builds the edge record. The mail quota is one `UPDATE … WHERE n < limit`, so two sends can't both take the last place.

R2 files, named Durable Objects, vars and secrets complete the set. Limits follow Cloudflare's wherever Cloudflare has one.

### Queues: one object, then many

We load-tested in production, for $0.79 of usage. One queue object delivers one batch at a time:

| One queue object | |
|---|--:|
| Delivered at batch size 10 | ~250 msg/s |
| Delivered at batch size 100 | ~2,000 msg/s |
| Bookkeeping per batch | ~40 ms |
| Sends accepted | ~16,000/s, then "writes too fast" |
| Sends refused in 100,000-message runs | 22–46% |

Cloudflare Queues handles about 5,000 msg/s per queue, so our queues shard themselves:

{{diagram:queue-shards}}

A shard that falls behind tells shard 0. Shard 0 then doubles the width, at most every 10 s, up to 8 (or `max_concurrency`, at most 32), and halves it after 3 quiet minutes ([queues.md](https://github.com/janwilmake/openpolsia/blob/main/research/queues.md), [benchmark](https://github.com/janwilmake/openpolsia/tree/main/prototypes/queue-bench)).

### What an object can't be

A Durable Object is a tiny single-threaded server with strongly consistent SQLite, an alarm and WebSockets. **That's enough to build almost anything.** Four things still need Cloudflare itself:

- **R2**, for bytes.
- **The edge and certificates**, for custom domains.
- **The Worker Loader**, to run code we didn't write.
- **Tail Workers**, for real CPU time.

Data that spans companies (accounts, wallets, Stripe, domains) lives in one D1 database. It's the one thing every company shares, and [it showed](#reliability-what-we-claim-and-what-we-don-t).

**Caches need help too.** A dynamically loaded Worker gets no Cache API, so we hand each sandbox its own `caches`, with the company and app in every key ([app-cache.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-cache.ts)).

## Frozen runtimes

Our wrapper runs inside every sandbox, where a change could break an app nobody watches. So, like `compatibility_date`, each app version runs on the **runtime it was deployed with**.

{{diagram:runtimes}}

Each runtime since `r18.js` is a frozen file, and a check enforces it. Two weeks in, we're at `r33.js`. **A platform deploy changes nothing inside a running app** ([runtimes/](https://github.com/janwilmake/openpolsia/tree/main/src/capabilities/hosting/runtimes)).

## How fast it is

The baseline is a plain Worker returning 11 bytes, measured from a laptop about 23 ms from Cloudflare.

| Path | req/s, 50 at once | p50 | p95 | p99 | Errors |
|---|--:|--:|--:|--:|--:|
| Plain Cloudflare Worker | 2,013 | 23.3 ms | 28.8 ms | 41.8 ms | 0 |
| Firmkit app at the edge (Worker Loader) | 1,939 | 24.4 ms | 31.4 ms | 43.3 ms | 0 |

{{diagram:perf}}

- **About 1 ms** over a plain Worker at the median, across about 132,000 sandboxed requests with no errors.
- **Warm database request:** about 20 ms on the server, the trip to where the object lives.

The raw numbers are in [RESULTS.md](https://github.com/janwilmake/openpolsia/blob/main/prototypes/app-runtime/RESULTS.md).

## The first visit was slow

That table is true, and it misled us. It measures an app that's already running.

A game I run on Firmkit still felt slow. Ten loads on one connection: **1.98 s for the first, 0.10–0.14 s for the rest.** In one morning of real use, 12 of 82 pages took over a second. Those 12 were 62% of all the waiting.

Cloudflare answers from many servers, and each has to start the app once. So every preview now says where its time went, in a `Server-Timing` header. This is the worst case, with everything asleep:

{{diagram:slow-start}}

Almost none of it is the app. It's us. What we changed:

| Before | Now |
|---|---|
| The record and the code came from one place in the world | Copies near the visitor, in KV, and one small object per region with the live version |
| A far company object could hold a visit for 1.5 s | 0.25 s, then the version we know |
| The record took several D1 reads, one after another | All at the same time |
| A company's object started wherever it was first asked for, often the US, and stayed there | Near its founder, in Europe, the Middle East and Africa |
| A database asked for a free place, then started | It starts, and asks meanwhile |
| A database loaded the app's whole bundle | It loads only our own small part |

The copies alone, on an app with a 1.2 MB file and a database, loaded from Amsterdam:

| | Before | With copies |
|---|--:|--:|
| Average | 1.6 s | 0.7 s |
| 2 s or more | 12 of 24 | 2 of 44 |

They're on for my own companies first.

**Next is our own size.** Every visit goes through our Worker, and that's 13.9 MB. We padded one small Worker to three sizes:

| Bundle | First byte, new server | Running server |
|---|--:|--:|
| 5 KB | 45 ms | 40 ms |
| 1.2 MB | 90 ms | 41 ms |
| 13.9 MB | 680–940 ms | 39–43 ms |

It's a small test, with nine starts at the largest size, but all nine were slow. Apps should get a small Worker of their own, without the dashboard, billing and ads. The goal is fewer than 1 in 100 visits over a second. We're not there yet.

## Metering the app can't fake

We bill at Cloudflare's list price plus 10%, so we count usage outside the app's reach.

{{diagram:metering}}

- **CPU:** a [tail Worker](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-tail.ts) gets each invocation's real `cpuTime`. A CPU loop measured 895 ms, and a 1.5 s wait measured 0 ([tail-check](https://github.com/janwilmake/openpolsia/blob/main/prototypes/tail-check/RESULTS.md)).
- **Object requests and busy time:** counted by the AppHost.
- **Rows and size:** reported from inside the sandbox, so we also check them [daily against Cloudflare's analytics](https://github.com/janwilmake/openpolsia/blob/main/src/platform/usage-reconcile.ts).
- **Storage:** billed per MB-day, at $0.20 per GB-month for SQLite and $0.015 for R2 ([usage.ts](https://github.com/janwilmake/openpolsia/blob/main/src/platform/usage.ts)).

Cloudflare's analytics had two gaps. An edge request counts as **two** invocations, the sandbox's labelled `__unknown__`. Storage comes per namespace about every 1.5 hours. So we count both ourselves.

## Reliability: what we claim, and what we don't

Cloudflare provides the network and the storage. We try not to be the weak link.

- **No object on the hot path.** A slow company object means visitors get the last known version, up to 60 s old.
- **Frozen runtimes.** A platform deploy can't break an app.
- **Preview, promote, and a one-call rollback.**
- **No surprise data loss.** A 7-day trash, imports that never overwrite unless asked, and a restore point before production scripts (up to a size limit).
- **Clean limits.** A full database refuses writes. A spent budget stops growth and never deletes anything.
- **Watched.** A public [status page](https://firmkit.ai/status) checks sites, apps, MCP, database and files at most once a minute.

**What broke.** On 11 December one company's large file copy, plus sums over every file once a minute, overloaded the D1 database that all companies share. Visitors of unrelated sites got errors. Now totals are kept instead of summed, one company's writes are paced, and a short database error is survived.

**The sneakiest bug.** We load an app's code once and share that load with everyone who asks meanwhile. When the visitor who started it leaves, Cloudflare ends their request, and the load never finishes: no error, no `finally`. Every later visitor on that server got a 503. A shared load now gets a `waitUntil`, and the next visitor can take it over ([one-at-a-time.ts](https://github.com/janwilmake/openpolsia/blob/main/src/platform/one-at-a-time.ts)).

Not claimed yet:

- a long-run uptime figure;
- point-in-time recovery (Durable Objects keep 30 days of it; we don't expose it);
- read replicas.

## Domains: one zone, every founder's name

Own domains are Cloudflare for SaaS, plus a lot of care.

**One zone serves everyone.** Each founder's hostname is a custom hostname on our zone. A CNAME to us is enough for Cloudflare to issue the certificate, and one `*/*` route brings every request to our Worker:

{{diagram:domain-routing}}

Hostnames live in D1, because we need them before we know the company. Each app gets a live domain and a preview that's never indexed. Its `firmkit.cloud` address then redirects to the live one ([domains.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domains.ts)).

{{diagram:domain-sequence}}

- **Nobody inherits a hostname:** one another company used before needs a fresh TXT token first.
- **Several hostnames per app,** with or without `www`. One is the main address, and page visits end up there.
- **Live DNS diagnosis:** we read DNS over HTTPS and give the steps in 12 providers' own field names, like GoDaddy's "Value (Points to)" ([domain-guide.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-guide.ts)). DNS answers are untrusted: we escape them and never follow them.
- **Connect with Cloudflare:** one OAuth sign-in adds the records. Nothing is replaced silently, and the token is revoked within 10 minutes ([domain-cloudflare.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-cloudflare.ts)).
- **Zero-downtime moves:** the certificate comes first, through a delegated `_acme-challenge` CNAME, then one `PUT` changes the record ([domain-move.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-move.ts)).
- **`*` for the AI:** point `*.example.com` at us, and the AI adds subdomains itself, each its own custom hostname, because wildcard hostnames are Enterprise-only ([domain-wildcard.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-wildcard.ts)).
- **[Firmkit DNS](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-dns-move.ts):** we copy the public records into a new zone and hand back two nameservers. The zone turning active proves ownership.
- **[Buying](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-sales.ts):** Cloudflare Registrar registers it in the founder's name, at Cloudflare's price plus 10%.

## Moving my own Workers: `firmkit-move`

My account had 145 zones and **622 Workers**: 415 to retire, 196 to move and 10 to keep. A move takes the code, the data, the secrets, the crons, the domain and the repo history.

Data is the hard part: **Durable Object storage can't be read from outside Cloudflare.** So the objects export themselves, through a small npm package:

```js
import { withFirmkitMove, firmkitObject } from "firmkit-move";
export default withFirmkitMove(app); // app: the worker's default export as before

// and in each Durable Object class whose data moves, first in its fetch:
const moved = await firmkitObject(this.ctx, this.env, request); if (moved) return moved;
```
<span class="code-src">Source: <a href="https://github.com/janwilmake/openpolsia/tree/main/packages/firmkit-move">packages/firmkit-move</a></span>

{{diagram:move-kit}}

- **`/__firmkit/export`:** each object exports its own data, page by page, and we compare counts. Then writes freeze (`POST`, `PUT`, `PATCH`, `DELETE` get a 503), and a second pass copies only the changed objects.
- **`/__firmkit/secrets`:** secrets go server to server, never through a chat or a log.

Without a token (one company, one host, at most 7 days), both routes answer 404. Exports are treated as untrusted input ([move-kit.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/move-kit.ts)). The first run found an object that nothing reaches by name, and moved it by id. Large R2 and KV data moves as server-side jobs ([PR #376](https://github.com/janwilmake/openpolsia/pull/376)).

## The switch, and the 522 gap

A switch deploys the app, compares every file byte for byte, makes the certificate while the old Worker still serves, then points DNS at us.

{{diagram:domain-switch}}

We switched 25 hostnames, one at a time, probing each every 2 to 3 seconds. More than one failed request meant a rollback:

- **23** had no failed request.
- **1** had a single 522.
- **1** had two 522s, 3 s apart, and was rolled back within 3 minutes.

All three 522s fell between two API calls: detaching the old Worker and creating the DNS record. We're closing that gap. More than 60 of my hostnames now run on Firmkit, and nothing is deleted from Cloudflare before 7 clean days.

## If you build on Durable Objects

<ol class="lessons">
<li><strong>Keep the hot path out of any one object.</strong> Objects are for data, not routing.</li>
<li><strong>Try a Durable Object before another product.</strong> Our KV, queues and cron runners are each a table and an alarm.</li>
<li><strong>Measure the limits you'll hit.</strong> The 10-sandbox and lifetime subrequest limits took one evening to find.</li>
<li><strong>Test on a new connection.</strong> A reload shows you the server that's already warm. Count the slow visits, not the average.</li>
<li><strong>Give every wait an end and a fallback.</strong> A slightly old answer now beats a fresh one in two seconds.</li>
<li><strong>Never share a promise between requests without <code>waitUntil</code>.</strong> It dies with the request that started it.</li>
<li><strong>Say where an object should live.</strong> The first <code>get()</code> decides, and it never moves.</li>
<li><strong>Freeze what you inject into other people's code.</strong> Never edit a released version.</li>
<li><strong>Meter outside the sandbox, and reconcile the rest.</strong> Tail Workers for CPU, Cloudflare's analytics daily.</li>
<li><strong>Move data with a digest and a freeze.</strong> Let the objects export themselves.</li>
<li><strong>Certificate first, then DNS.</strong> Then find the gap between your own API calls.</li>
</ol>

## Why build it this way

Cloudflare solved the hard parts: code everywhere, consistent storage, certificates for millions of hostnames. We add the layer a founder, or their AI, can use without an account, a key or a dashboard.

`firmkit-move` is on npm. Firmkit is one connector for Claude or ChatGPT at [firmkit.ai](https://firmkit.ai), free to start. Building on Durable Objects too? jan@firmkit.cc.

<aside class="code-box">
<h2>Read the code</h2>
<ul>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-edge.ts">app-edge.ts</a><span>the edge, the record and its stamp</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-host.ts">app-host.ts</a><span>the AppHost and its one facet</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts">app-runtime.ts</a><span>what we add inside the sandbox</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/tree/main/src/capabilities/hosting/runtimes">runtimes/</a><span>the frozen runtimes</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-crons.ts">app-crons.ts</a><span>crons and their runners</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/research/queues.md">research/queues.md</a><span>queues, shards and the load test</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-tail.ts">app-tail.ts</a><span>real CPU time from a tail Worker</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/platform/usage-reconcile.ts">usage-reconcile.ts</a><span>the daily check against Cloudflare</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domains.ts">domains.ts</a><span>own domains on Cloudflare for SaaS</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/tree/main/packages/firmkit-move">packages/firmkit-move</a><span>the move kit</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/tree/main/prototypes">prototypes/</a><span>every benchmark, with raw results</span></li>
<li><a href="https://github.com/janwilmake/openpolsia">the whole repo</a><span>AGPL-3.0</span></li>
</ul>
</aside>
