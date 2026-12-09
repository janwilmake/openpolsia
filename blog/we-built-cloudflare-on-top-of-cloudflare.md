---
title: We built Cloudflare on top of Cloudflare
date: 2026-12-09
author: Jan Wilmake
summary: Firmkit runs other people's Workers inside one Worker. Every app is a sandbox loaded at runtime, every app database is a Durable Object we own. How it fits together, what broke, the numbers, and how we moved 25 of my own hostnames onto it in one night.
---

Firmkit runs other people's Cloudflare Workers inside a single Cloudflare Worker. Every customer app is a sandbox we load at runtime, and every customer database is a Durable Object that belongs to us.

On the night of 8 December we used it to move 25 hostnames of my own side projects off plain Workers. They moved one at a time, each watched by a request every few seconds. 23 didn't drop a single request. This post covers how that works, what broke on the way, and the numbers, with links to the code. [All of it is open source](https://github.com/janwilmake/openpolsia).

## Isn't this just a wrapper?

Yes, on purpose. Underneath are Cloudflare's primitives, unchanged. On top is a different product for a different customer.

A developer on Cloudflare has an account, API keys, wrangler, a dashboard and a credit card. Our customer is a founder who often has none of those, and who mostly works through their AI. They say "start a company for my idea" in Claude or ChatGPT, and a few minutes later there's a website, an app with a database, email, payments and a domain. Every company can run many apps, each with its own code, data, crons, queues and files.

{{diagram:same-engine}}

So the wrapper is where the product lives:

- **The tenant is a company, not an account.** One MCP connector, zero accounts, zero API keys. A company can be handed to someone else, with its apps, data and domains.
- **Everything around the code is included.** Email from the company's own domain, Stripe payments, domains, cookie-free analytics, crons and file storage come with every app. Nothing to sign up for elsewhere.
- **Money and public actions wait for a human.** A live payment, a refund or a social post goes out only after the founder approves it. The AI can build anything, but it can't spend or speak in public on its own.
- **Billing per company, from a wallet.** Usage is counted at Cloudflare's list prices, with 10% on top above what's included, and paid from a prepaid wallet with a budget stop. No credit card on a cloud account.
- **Safety nets for people who don't read diffs.** Every app has a preview, a rollback, and a 7-day trash for deletes.
- **A way in.** Existing Workers can move in with their data, using a small npm package, `firmkit-move`.

**What we give up.** We're a tenant of Cloudflare, so a customer gets Cloudflare's limits and then ours on top. When a Durable Object limit bites, it bites our objects. A Cloudflare outage is our outage. Some things Cloudflare does natively, we have to rebuild from smaller parts, and the rest of this post is mostly about that.

## Three Cloudflare pieces, in one sentence each

- **Durable Object (DO):** a tiny server with its own SQLite database. Cloudflare keeps each one in a single place in the world and sends every request for it there, so it's consistent without locks and costs almost nothing when idle.
- **Worker Loader:** starts a sandboxed Worker from code you hand it at runtime. It gets its own isolate, its own `env`, and only the bindings you give it.
- **Facet:** a Durable Object running inside another Durable Object. The child is a class from a loaded Worker, with its own separate SQLite database.

Everything below is built from those three, plus R2, D1 and Cloudflare for SaaS.

## Version one: one object per company, and its ceiling

The platform is one Worker. Accounts and billing live in D1. Everything that belongs to one company lives in one Durable Object per company: its apps and their versions, documents, email, analytics, usage, trash, and the one alarm that wakes the company when something is due.

The first app runtime followed that shape. Every request to every app of a company went through that company's object, which loaded the app's code with the Worker Loader and ran it. That was simple and correct. Then we measured it.

{{diagram:before-after}}

Two numbers changed the design:

1. **600 to 750 requests a second, for the whole company.** All of a company's apps shared one object, and an object handles one thing at a time. The median request took 81 ms with 50 clients, and 242 ms with 200.
2. **An eleventh busy sandbox fails at once.** One Durable Object can have at most 10 *distinct* loaded Workers with a request in flight. The eleventh gets a 503 immediately, with no queueing: `Dynamic worker concurrency limit exceeded`. Many requests to the same loaded Worker are fine. But a company with a few slow apps plus their previews would hit it, and which requests lose is random.

The lesson: keep the hot path out of any single object. An object should exist only where data has to live in one place.

## The shape now

{{diagram:whole-picture}}

**Static and stateless apps are answered at the edge.** Whichever copy of our Worker receives a request looks up the hostname, loads the app's sandbox right there, and answers. It never waits on the company's object for an ordinary visit.

It does need to know which version is live, whether the app is turned off, and whether today's limit is used up. So it keeps a small **record** of each app: the version, its file list, the plan and limits, and a SHA-256 stamp over all of it. The record is used as is for 2 seconds. After that it's still used, while a background request asks the company's object "still this stamp?" (stale-while-revalidate). Only a record older than 10 seconds makes a request wait, for at most 1.5 seconds. After that, a record up to 60 seconds old is still served. Usage, logs and CPU time go back to the company in batches after the response.

The effect: a deploy, rollback, turned-off app or rotated secret reaches every visitor within about two seconds, and we never invalidate a cache by hand. Whatever changes the record changes its stamp. ([app-edge.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-edge.ts))

**Apps with a database run as real Durable Objects.** Every object of an app (`App "main"`, or `Room "room-42"`) is its own Durable Object of ours, an **AppHost**, holding exactly one facet: the app's own class.

## An AppHost and its one facet

{{diagram:apphost}}

The AppHost is named `company:app:env:class:name`. It loads the app's code through the Worker Loader and starts the class as a facet:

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

`loaderId` covers everything that can change what the sandbox sees: the content hash, the plan, the runtime version, and the dates of the app's secrets and payment key. A deploy or a replaced secret makes a new id, and the facet restarts on its next request.

Only our code holds the AppHost binding: the edge, the company's object, and the binding that lets one object call another. Each of these fixes the company, app and environment, and the app can't change them. The first time an AppHost runs, it registers with its company's object, and after that it refuses requests meant for anyone else.

One database does about **1,100 to 1,200 requests a second**, reads or writes. Overload shows up as waiting, not as errors (we tried 400 in flight). A hundred databases scaled linearly until the laptop sending the requests ran out.

### What facets taught us

We checked what a facet can do before building on it ([facet-check results](https://github.com/janwilmake/openpolsia/blob/main/prototypes/facet-check/RESULTS.md)). Memory, `blockConcurrencyWhile`, the key-value API next to SQL, RPC methods and WebSockets (hibernation included) all work. Three things didn't, or not the way we expected:

**Facets can't set alarms.** The error is `Facets currently cannot set alarms.` So the code we add to the sandbox replaces the app's alarm methods and sends the calls to the AppHost:

```js
// In the sandbox (app-runtime.ts): the app's alarm calls go to its AppHost
__put(s, "setAlarm", (time) => alarm("set", time));
__put(s, "getAlarm", () => alarm("get"));
__put(s, "deleteAlarm", () => alarm("delete"));
```
<span class="code-src">Source: <a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts">src/capabilities/hosting/app-runtime.ts</a></span>

The AppHost sets its own alarm. When it fires, it starts the facet and calls the app's `alarm(info)`, with the retry count, exactly as Cloudflare would.

**A facet's subrequest budget lasts its whole life.** We measured that a facet's 1,001st outgoing call throws `Too many subrequests by single Worker invocation`, counted over any number of requests and alarms, until the instance is replaced. A busy queue stalled on it about every 900 batches. Now the runtime marks the facet as spent when it sees that error, and the AppHost restarts it as soon as nothing is in flight. A facet holding WebSockets isn't restarted, because that would close them.

**The parent can't see the child's size.** An AppHost's own `databaseSize` leaves out its facet. We wrote 1.25 GiB into a facet while its parent reported 4,096 bytes. So the wrapper reports the facet's size with each answer, and the daily reconciliation (below) checks it.

## Everything is a Durable Object

People expect the Workers API they know, and so do my own old Workers. A Worker repo with its wrangler config deploys as it is: crons, queues, KV and all. The surprise for me was how little that took, because every one of those bindings turned out to be a Durable Object with a table and an alarm.

{{diagram:do-table}}

**App databases.** A `class App` is a facet inside its own AppHost, as above: the founder's class, with its own SQLite. ([app-host.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-host.ts))

**KV.** Each namespace is one Durable Object, a class we add to the app's sandbox and host in an AppHost like the app's own objects, so its rows, storage and limits count as the app's. A key is one row in a `kv` table, with its value, metadata and expiration. `list({prefix})` is a range scan on the primary key. Expired keys are never returned, and later writes sweep them out. A value over 1 MB is split across rows, since a row of a Durable Object's SQLite holds at most 2 MB. The store and the binding together are under 300 lines. One honest difference: there's one copy, so a read sees a write at once, but a read from far away also travels to that one object. ([app-runtime.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts))

**Queues.** The same trick: one object per queue. `send` is an `INSERT` plus an alarm for when the next batch is due. The alarm writes a lease, then runs the app's own `queue()` handler inside that object. A restart mid-delivery therefore counts as a failed attempt, not a lost message. Acks, retries with a delay, a dead-letter queue after `max_retries`, and 4 days of retention all follow Cloudflare's rules. With shards (below) it's about 600 lines.

**Crons**, down to every minute. The company's one alarm finds the crons that are due. It doesn't run them: it records the run and hands it to a **runner**, a Durable Object per app, environment, cron and slot, which runs it from its own alarm. So a run may take 15 minutes, Cloudflare's own limit, without holding up the company's other work. At most three runs of one cron overlap, and a missed run happens once instead of piling up. A company gets up to 1,000 crons, Cloudflare's per-account limit. ([app-crons.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-crons.ts), [app-cron-runner.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-cron-runner.ts))

**Alarms for facets.** Facets can't set alarms, so the AppHost sets its own and forwards it (the excerpt above). The queues' alarms go the same way.

**D1.** `env.DB` gets D1's Workers API on one object's SQLite per binding. That covers `prepare`, `bind`, `first`, `all`, `run`, `raw`, `batch` as one transaction, `exec`, sessions and bookmarks, and D1's own errors. D1 itself is SQLite in a Durable Object, so the SQL and the data stay exactly the same. A test runs the same 52 steps on this and on Miniflare's real D1, inside workerd, and requires the same results, types, `changes`, `last_row_id` and error texts. The same test reads a real D1 through the move kit and imports it here, and the same rows come back. There are no read replicas yet: everything reads from the primary ([the plan](https://github.com/janwilmake/openpolsia/blob/main/research/d1-replicas.md)). ([app-runtime.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-runtime.ts), [app-d1-test.ts](https://github.com/janwilmake/openpolsia/blob/main/scripts/app-d1-test.ts), [d1-workerd-test.ts](https://github.com/janwilmake/openpolsia/blob/main/scripts/d1-workerd-test.ts))

**The company.** One object per company holds its apps and versions, documents, email, tasks and trash. It also holds the counters: usage per app and day, and analytics, which the edge sends in batches with the visitor already hashed. The daily mail quota is one `UPDATE … WHERE n < limit`, so two sends at the same moment can't both take the last place. And it builds the **edge record** that every edge isolate caches and checks by its stamp.

The rest of the bindings, R2 files under the company's own prefix, Durable Objects under their own binding names, vars and secrets, sit on top of the same parts. Limits follow Cloudflare's wherever Cloudflare has one, so code that works there works here.

### Queues: one object, then many

We load-tested queues in production. One queue object delivers about **250 messages a second at batch size 10, and 2,000 at batch size 100**. It delivers one batch at a time, with about 40 ms of bookkeeping per batch. It took about 16,000 sends a second, and past that it refused them with "writes too fast". In the 100,000-message runs, between 22% and 46% of sends were refused. The whole test cost $0.79 of usage.

Cloudflare Queues handles about 5,000 messages a second per queue, so a single object wasn't enough. Queues now spread over more objects by themselves:

{{diagram:queue-shards}}

A queue starts as one object (shard 0). Producers send each batch to a random shard. A shard that stays behind for longer than its batch timeout tells shard 0, which doubles the width, at most every 10 seconds, up to 8 shards or `max_concurrency` (at most 32). After 3 quiet minutes, it halves again. A queue stored before shards existed keeps working unchanged, because shard 0 has the old name. ([research/queues.md](https://github.com/janwilmake/openpolsia/blob/main/research/queues.md), the [benchmark app](https://github.com/janwilmake/openpolsia/tree/main/prototypes/queue-bench))

### What an object is, and what it can't be

A Durable Object is a tiny single-threaded server with strongly consistent SQLite, an alarm and WebSockets. Single-threaded means no locks. SQLite means indexes and transactions. The alarm means it can wake itself up. Together that's enough to rebuild a key-value store, a queue, a scheduler, a SQL database and a tenant's whole control plane. **You can build almost anything on Durable Objects.**

Not everything, though. Four things still need Cloudflare itself:

- **R2** for the bytes of files.
- **The edge network and certificates**, for custom domains.
- **The Worker Loader**, to run code we didn't write.
- **Tail Workers**, for real CPU time.

Our own data that spans companies (accounts, sign-in, wallets, Stripe and domains) lives in one D1 database. It's small, and it doesn't belong to any one company's object.

## Frozen runtimes, like compatibility dates

We add a small wrapper around every app. It captures logs, reports sizes, handles crons and queues, forwards alarms, and provides the sign-up and sign-in helpers. That wrapper is code inside the founder's sandbox, so changing it could break a live app that nobody is watching.

So we copied Cloudflare's `compatibility_date`. Every app version runs on the **runtime it was deployed with**. A runtime is a frozen file, `runtimes/r18.js`, `r19.js`, `r20.js`, and a released file is never edited, not even for a fix. A check fails when the current source builds anything other than the frozen file of the current version.

{{diagram:runtimes}}

The rule this buys us: **a platform deploy changes nothing inside a running app.** Only the app's own deploy moves it to the newest runtime. Platform code outside the sandbox still has to keep working with every runtime that's still live, and a test runs the basic app suite on each one. ([runtimes/](https://github.com/janwilmake/openpolsia/tree/main/src/capabilities/hosting/runtimes))

## How fast it is

We measured every layer before building on it. The baseline was a plain Worker returning the same 11 bytes, hit from one laptop about 23 ms from the nearest Cloudflare location.

| Path | req/s, 50 at once | p50 | p95 | p99 | Errors |
|---|--:|--:|--:|--:|--:|
| Plain Cloudflare Worker | 2,013 | 23.3 ms | 28.8 ms | 41.8 ms | 0 |
| Firmkit app at the edge (Worker Loader) | 1,939 | 24.4 ms | 31.4 ms | 43.3 ms | 0 |

{{diagram:perf}}

- **A Firmkit app at the edge costs about 1 ms at the median** over a plain Worker. About 132,000 sandboxed requests had no errors.
- **Cold start:** loading new app code at the edge adds about 20 ms, once per machine (7 ms of that is fetching the code). A brand-new database adds about 270 ms, once per database, ever.
- **A warm request to a database** costs about 20 ms on the server. That's the round trip from the edge to wherever the object lives, and objects stay where they were created.

Each of these is in [prototypes/app-runtime/RESULTS.md](https://github.com/janwilmake/openpolsia/blob/main/prototypes/app-runtime/RESULTS.md), with the raw results, so you can check our numbers.

## Metering the app can't fake

Usage is billed at Cloudflare's list price, plus 10% above what's included. So we have to count it honestly, and as far as possible outside the app's reach.

{{diagram:metering}}

- **CPU time** comes from a **tail Worker** attached to every stateless sandbox. After each invocation, Cloudflare hands the tail that invocation's real `cpuTime`, outside the sandbox. A CPU loop measured 895 ms. Waiting 1.5 seconds measured 0. ([app-tail.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/app-tail.ts), [tail-check results](https://github.com/janwilmake/openpolsia/blob/main/prototypes/tail-check/RESULTS.md))
- **Durable Object requests and busy time** are counted by the AppHost. Cloudflare bills objects by duration, not CPU.
- **Rows read and written, and database size,** are summed by the wrapper inside the sandbox, so app code could in theory report less. That's why the next step exists.
- **Once a day,** we read Cloudflare's GraphQL Analytics for every AppHost: its active time, rows and requests, as counted by Cloudflare. We compare them with our numbers per company and day, and flag drift. ([usage-reconcile.ts](https://github.com/janwilmake/openpolsia/blob/main/src/platform/usage-reconcile.ts))
- **Storage** is bytes × time, billed per MB per day: $0.20 per GB-month for SQLite and $0.015 for R2, Cloudflare's own prices. ([usage.ts](https://github.com/janwilmake/openpolsia/blob/main/src/platform/usage.ts))

Analytics surprised us twice. An edge-loaded request is **two** Worker invocations: ours, plus the sandbox's, which shows up as `__unknown__` with nothing to tie it to an app. And storage is reported per namespace, about every 1.5 hours, with no per-object breakdown. So for those two, we count ourselves.

## Reliability: what we do, and what we don't claim

Most of the reliability is Cloudflare's: the network, the isolates, and the durability of Durable Object storage and R2. Our job is not to add a weaker link on top.

- **No single object on the hot path.** If a company's object is slow or restarting, the edge keeps serving the app's last known version for up to 60 seconds while it checks again in the background.
- **Nothing changes under a running app.** Thanks to frozen runtimes, a platform deploy can't break a founder's app.
- **Preview, then live, then rollback.** The founder's AI tests on the preview and promotes, and a rollback is one call.
- **Data isn't replaced by surprise.** Deletes go to a 7-day trash. Imports refuse to overwrite data unless asked to. A script that changes production data makes a restore point first, up to a size limit.
- **Limits fail cleanly.** A full database turns writes away with a clear error. A spent budget stops growth, but never deletes anything.
- **We watch it.** A public [status page](https://firmkit.cc/status) checks the sites, apps, MCP, database and file storage at most once a minute.

What we can't claim yet: an uptime figure over a long period (the status page is young and shows no incidents so far), point-in-time recovery for app databases (Durable Objects keep 30 days of it, but we don't expose it yet), and read replicas near the user (designed, not built).

## Domains: one zone, every founder's name

For a founder, the site on their own domain is the moment the business feels real. It's also where hosting usually gets hard: DNS records, certificates, www or not, mail records. The founder shouldn't have to learn any of it, and their AI shouldn't have to guess. This is a big part of the product, and most of it is Cloudflare for SaaS plus a lot of care.

**One zone serves everyone.** Every founder's hostname is a Cloudflare for SaaS custom hostname on one zone of ours. The founder points a CNAME at our fallback hostname, Cloudflare validates it over HTTP and issues the certificate, and the request reaches the same Worker as everything else through one `*/*` route. That Worker turns the hostname into three names:

{{diagram:domain-routing}}

Each app gets one production and one preview domain, and the preview is never indexed. Once the own domain is live, the company's `firmkit.cloud` address redirects to it. Hostnames are looked up in D1, because a hostname has to be found before we know which company it belongs to. ([domains.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domains.ts))

**Nobody inherits a hostname.** A new hostname only needs the CNAME. One that another company connected before also needs a TXT record with a fresh token, and until it's there nothing is created at Cloudflare. Otherwise a CNAME left behind by an earlier owner could be claimed by whoever asked next.

**www by default.** A founder types `example.com` and gets `www.example.com`. The bare domain comes along, as its own custom hostname that redirects to www. Where the provider can point the bare domain at us, that's automatic: CNAME flattening on Cloudflare, an ALIAS record elsewhere. Where it can't, it's the registrar's forwarding, which is one more step. ([domain-setup.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-setup.ts))

{{diagram:domain-sequence}}

**The diagnosis reads live DNS.** Over DNS-over-HTTPS we find the provider by its nameservers and what www and the bare domain point to right now. The guide knows twelve providers by name and uses each one's own field names: GoDaddy's "Value (Points to)", Porkbun's "Answer", Route 53's "Record name". Problems come out as one short line for the domain page and a longer "we see / we need" for the AI and the emails. The same functions run the domain page, the share link, the emails and the AI's `checkDomain` tool, so they never disagree. DNS answers are untrusted text from the internet: we compare them and show them escaped, and never follow them. ([domain-guide.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-guide.ts), [domain-dns.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-dns.ts))

**Connect with Cloudflare.** When the domain's DNS is at Cloudflare, one OAuth sign-in (`zone.read`, `dns.write`) adds the records. It isn't Domain Connect, just Cloudflare's own OAuth. A zone only counts when it's active *and* the internet's nameservers for the domain are that zone's, because anyone can add any domain to their own account as a pending zone. A record already in the way is never replaced silently: the founder sees it and decides. A Worker's custom domain is never touched. The token is stored encrypted for at most 10 minutes and revoked when we're done. ([domain-cloudflare.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-cloudflare.ts))

**A check every 15 minutes.** It emails the founder when the domain goes live and when it's been stuck for 48 hours. A domain that never connects gets a warning after 7 days and is released 7 days after that. Nobody has to remember to come back and look.

**Moving without downtime.** An address that still serves a site elsewhere doesn't switch the usual way. The hostname is made with TXT validation, and the founder (or Connect with Cloudflare) first adds a `_acme-challenge` CNAME that delegates the certificate to Cloudflare, which renews through it from then on. Off Cloudflare there's also a pre-validation TXT. Only then does the record change, and we ask Cloudflare to check at once. Through Connect with Cloudflare, the old record is changed into ours with one `PUT`, so there's never a moment without a record. That's the order my own switches used ([below](#the-switch-and-the-522-gap)). Their 522s came from the one step that isn't a single edit: detaching an old Worker before its name can point at us. ([domain-move.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-move.ts))

**A domain the AI can use.** With one more CNAME, `*.example.com`, the AI puts new apps on subdomains by itself, with no step for the founder. Wildcard custom hostnames are Enterprise-only, so each subdomain gets its own custom hostname with HTTP validation, which works as soon as the wildcard record resolves to us. `*` is only allowed on a registrable domain, never on a public suffix like `co.uk` (we check the Public Suffix List). When two companies claim one zone, the newest TXT or Cloudflare proof wins, so a claim can never lock the real owner out. On zones whose DNS we host there's also a real catch-all, every subdomain to one app, one level deep because that's what Universal SSL covers. ([domain-wildcard.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-wildcard.ts), [domain-catchall.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-catchall.ts))

**Email on the domain.** `hello@example.com` sends and receives through Resend, on up to 3 domains per company. The records go in through the same Cloudflare sign-in or by hand, never over an existing record and never over the domain's own MX or SPF. Receiving is only turned on when the domain has no MX at all, so a company already on Google Workspace keeps its mail. A domain not verified within 72 hours is removed, and the founder gets an email either way. ([mail-domain.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/email/mail-domain.ts))

**Firmkit DNS.** A domain registered elsewhere can move its DNS to us. We make the zone, copy in what public DNS shows (MX, SPF, DKIM, DMARC, www, the common names, what's connected here) and hand back two nameservers. Nothing changes until the founder sets those at their registrar. The proof of ownership is the zone turning active, which only whoever controls the domain can cause. We refuse domains with DNSSEC on, because the domain would stop resolving. ([domain-dns-move.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-dns-move.ts))

**Buying a domain** is built and still behind a switch ("soon" on the site). It works through Cloudflare Registrar, on a separate account, with the founder as registrant: we resell, and Cloudflare is the registrar. The price is Cloudflare's plus 10%. The founder pays by their own click on Stripe Checkout, the domain is registered only after the verified webhook, and any failure is refunded at once. A renewal is charged 35 days before expiry, and if it isn't paid, auto-renew goes off: we never pay Cloudflare for a renewal the founder didn't. ([domain-sales.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-sales.ts))

## Moving my own Workers: `firmkit-move`

My Cloudflare account had 145 zones and **622 Workers**. Going through them: 415 to retire, 196 to move, 10 to keep on Cloudflare. Moving means everything: the code, the data, the secrets, the crons, the domain, and the repo with its history.

Code is easy. Data is the hard part, because **Durable Object storage can't be read from outside Cloudflare.** No API lists an object's rows. So the objects read themselves. `firmkit-move` is a small npm package you add to the old Worker:

```js
import { withFirmkitMove, firmkitObject } from "firmkit-move";
export default withFirmkitMove(app); // app: the worker's default export as before

// and in each Durable Object class whose data moves, first in its fetch:
const moved = await firmkitObject(this.ctx, this.env, request); if (moved) return moved;
```
<span class="code-src">Source: <a href="https://github.com/janwilmake/openpolsia/tree/main/packages/firmkit-move">packages/firmkit-move</a></span>

{{diagram:move-kit}}

It adds two routes behind one token:

- **`/__firmkit/export`** routes to an object by name or id. The object exports its own storage, its SQLite tables and key-value pairs, one page at a time, or a digest of all of it. Firmkit imports the pages into the new object and compares the counts. Right before the switch, the old Worker freezes writes (`POST`, `PUT`, `PATCH` and `DELETE` get a 503), and a second pass copies only the objects whose digest changed.
- **`/__firmkit/secrets`** sends the Worker's own secret values server to server into one-time links on Firmkit. No secret passes through a chat, a laptop or a log.

Everything the old Worker sends is treated as untrusted input: one `CREATE` per schema object, no platform table names, rows only into the tables of that export, sizes measured on our side. The token is bound to one company and one host, expires within 7 days, and without it both routes answer 404. ([move-kit.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/hosting/move-kit.ts))

The first live run already paid for the design. One namespace held an object that the code never reaches by name: its origin unknown, reachable only by its id. Because the import can list objects through Cloudflare's API and copy them by id as well as by name, it came along anyway. Large R2 buckets and KV namespaces now come through the same kit as server-side jobs ([PR #376](https://github.com/janwilmake/openpolsia/pull/376)).

## The switch, and the 522 gap

A domain moves in this order. First the new app is deployed, and every file is compared byte for byte with the live site. Then the certificate is made while the old Worker still serves: a `_acme-challenge` CNAME delegates validation to Cloudflare, so the certificate is ready before any traffic moves. Then the DNS points to Firmkit. ([domain-move.ts](https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-move.ts))

{{diagram:domain-switch}}

On the night of 8 December we switched 25 hostnames this way, one at a time, sending a request every 2 to 3 seconds to each. The rule was: more than one failed request in the switch window, and we roll back.

- 23 had no failed request at all.
- One saw a single 522.
- One saw two 522s three seconds apart, crossed the rule, and was back on the old Worker within three minutes.

All three 522s sit in the same place. Detaching the old Worker and creating the new DNS record are two API calls, and a request that lands between them has nowhere to go. That gap is what we're closing before the next batch. More than 60 of my hostnames now run on Firmkit. Nothing on Cloudflare gets deleted until a move has run clean for 7 days.

## If you build on Durable Objects

What I'd tell myself a month ago:

<ol class="lessons">
<li><strong>Keep the hot path out of any one object.</strong> A Durable Object is a superb place for data and a bad place for routing. Measure what one object does before you put a whole tenant behind it.</li>
<li><strong>Try a Durable Object before another product.</strong> Our KV, queues and cron runners are each a table and an alarm. You get one copy, strong consistency and your own limits, and the code is small enough to read.</li>
<li><strong>Measure the limits you'll hit.</strong> The 10-sandboxes-per-object limit and the facet's lifetime subrequest budget aren't on the pricing page. We found both by load-testing a prototype for an evening.</li>
<li><strong>Freeze what runs inside other people's code.</strong> Version the code you inject, and never change a released version.</li>
<li><strong>Count usage outside the sandbox where you can, and reconcile the rest.</strong> Tail Workers give you real CPU time. Cloudflare's analytics give you a daily second opinion.</li>
<li><strong>Move data with a digest and a freeze.</strong> Copy while the old system runs, freeze writes, then copy only what changed. Make the objects export themselves.</li>
<li><strong>Certificate first, then DNS.</strong> Then find the gap between your own API calls.</li>
</ol>

## Why build it this way

Cloudflare already solved the hard parts: running code everywhere, strongly consistent storage in one place, certificates for millions of hostnames. Our part is the layer that a founder, or their AI, can use without an account, a key or a dashboard, and that bills a company rather than a credit card.

If you run Workers yourself and want to move them, `firmkit-move` is on npm. Firmkit itself is one connector you add to Claude or ChatGPT at [firmkit.cc](https://firmkit.cc), free to start. If you're building something like this on Durable Objects, I'd love to compare notes: jan@firmkit.cc.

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
<li><a href="https://github.com/janwilmake/openpolsia/tree/main/packages/firmkit-move">packages/firmkit-move</a><span>the move kit</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/blob/main/src/capabilities/domains/domain-move.ts">domain-move.ts</a><span>moving a domain without downtime</span></li>
<li><a href="https://github.com/janwilmake/openpolsia/tree/main/prototypes">prototypes/</a><span>every benchmark, with raw results</span></li>
<li><a href="https://github.com/janwilmake/openpolsia">the whole repo</a><span>AGPL-3.0</span></li>
</ul>
</aside>
