---
title: We built Cloudflare on top of Cloudflare
date: 2026-12-12
author: Jan Wilmake
author_url: https://x.com/janwilmake
author_role: Co-founder - Head of Product & AI
author_org: Hyre.io
author_org_url: https://hyre.io
author_photo: /jan-wilmake.png
summary: A ten-minute idea shouldn't need an hour of setup. So we run other people's Workers inside one Worker. It was as fast as the real thing, until I moved my busiest ones in.
---

A friend of mine has noisy neighbours. It got so bad that they're thinking about moving. The hard part is proving it.

So I had an idea: put an old phone by the wall and let it record only when it gets loud. Then help them take the proof to the right people.

With AI, I can build that in minutes. But to get it into my friend's hands I also need a domain, email and payments. Each one wants a login and an API key, and AI isn't great at either. So ten minutes of prompting becomes an hour of setup, and I've paid that hour for several companies.

That's just dumb. It's usually where a quick idea ends.

This one didn't. I made [Thin Walls Club](https://thinwallsclub.com) on my walk to work, on a voice call with Claude on my phone. It took about 15 minutes of brainstorming and prompting. Claude did the rest, on the morning of 11 December:

| Time | What happened |
|---|---|
| 9:10 | The first version of the recorder is written |
| 9:14 | It's online |
| 9:22 | It has its own domain |
| 9:24 | Email is set up |
| 9:37 | It can take payments, through a Stripe account I already had |
| 9:45 | There's a Dutch page too |

It did that through Firmkit, the thing I'm building: one connector, no Cloudflare account, no keys. My part was talking, and paying for the domain.

Under the hood, it means running other people's Cloudflare Workers inside one Cloudflare Worker. It looked as fast as the real thing. Then I moved in my own busy Workers, with millions of page views a month, mostly from bots. And all the others got slow too.

## Isn't this just a wrapper?

Yes. The engine is Cloudflare's. What we add is everything a founder would otherwise set up by hand.

{{diagram:same-engine}}

Three pieces of Cloudflare make it possible:

- **Worker Loader** starts a sandboxed Worker from code you hand it at runtime.
- **Durable Objects** are tiny servers, each with its own SQLite database.
- **Facets** are Durable Objects inside another one. That's how an app gets a database that we control.

## The eleventh app got an error

Version one sent every visit through one Durable Object per company. It was simple, correct and too slow: 600 to 750 requests a second for a whole company.

Worse, an object can run only ten of these sandboxes at a time. The eleventh busy app got an error at once.

{{diagram:before-after}}

So now the server that gets your visit runs the app right there. Objects are only for data.

## Everything is a Durable Object

This is the part I love. A Durable Object is a tiny server with a name, its own SQLite database and one alarm. Only one copy of it runs, so there's nothing to lock. Asleep, it costs almost nothing.

I've been making [little tools for them](https://itscooldo.com) since last year. The great revelation: so much of a cloud is one of these in disguise. A queue is a table and an alarm. KV is just the table.

**Facets are the real game changer.** A facet is an object inside your object, running somebody else's code, with a database of its own:

```ts
// The object around an app, trimmed
const worker = LOADER.get(version, () => appCode);
if (running !== version) facets.abort("obj", new Error("New version"));
// New code, same database
return facets.get("obj", () => ({ class: worker.getDurableObjectClass("App") }));
```

So I'm the landlord and the app is the tenant. I can meter it, stop it or give it new code, and its data stays. It can only reach what I hand it.

Here's what we built that way:

{{diagram:objects}}

So most existing Worker repos deploy as they are.

Not everything fits in an object. Files are in R2, and the network and the sandboxes are Cloudflare's. And a few things need one list of everybody, like accounts and domains. Remember that list. It comes back.

## As fast as the real thing

| 50 requests at once | Requests a second | Median |
|---|--:|--:|
| Plain Cloudflare Worker | 2,013 | 23.3 ms |
| App on Firmkit | 1,939 | 24.4 ms |

One millisecond. It looked done.

## Then I moved my busiest Workers in

Some of my own Workers get millions of page views a month, mostly from bots. When I moved them to Firmkit, the other apps got slow too, also the ones that had nothing to do with them.

I feared the worst: that this was a limit of facets, of all this new technology, and that the whole thing would be a flop.

It turned out to be two things.

**One database that everyone shared.** Almost everything is separate per company, except one database for accounts, domains and the list of files.

In my first version, every visit to every app asked that database first: whose app is this? It's the easy way to build it, and it's a trap. Every app is then as slow as that one database, and they all go down together. Now a server remembers the answer for ten seconds, and keeps using it when the database is in trouble. It should leave the visit altogether, and it will.

Then I moved one busy site in. That meant copying about 110 files a second, while we kept adding up every file a company has. The database gave up, and visitors of other companies' sites got errors. Now those totals are kept, not counted, and each company's copying is paced.

Bots cost us too. Every visit wrote about 13 rows in its company's own database. For a busy company it's now less than one.

**Slow starts.** These had been there all along. We just never looked, so we started measuring like a visitor, not like a benchmark. Ten loads of one app on one connection: **1.98 seconds for the first, 0.10 to 0.14 for the rest.** Our table had only measured the rest.

In one morning of testing, 12 of 82 pages took over a second. Those 12 were **62% of all the waiting**.

## It wasn't Cloudflare. It was us.

Cloudflare answers from many servers, and each one has to start the app once. So we made every preview say where its time goes. This is the worst case, with everything asleep:

{{diagram:slow-start}}

Look at the red bars. We asked one place in the world which version was live. Then we loaded the whole app a second time, just to open its database.

The facets were fine. Good news, because our own mistakes we can fix:

| Before | Now |
|---|---|
| Code and live version came from one place in the world | Copies near the visitor |
| A company lived wherever it was first asked for, often the US | Near its founder, in Europe, the Middle East and Africa |
| A slow answer could hold a visit for 1.5 s | 0.25 s for most apps, then the version we know |
| A database loaded the whole app to start | Only our own small part |

The copies alone, on a test app loaded from Amsterdam:

| | Before | With copies |
|---|--:|--:|
| Average | 1.6 s | 0.7 s |
| 2 s or more | 12 of 24 | 2 of 44 |

They're on for my own companies first.

## Our own code is too big

Every visit goes through our Worker, and that's 13.9 MB. We padded one small Worker to three sizes and measured the first answer from a new server:

| Size | First answer |
|---|--:|
| 5 KB | 45 ms |
| 1.2 MB | 90 ms |
| 13.9 MB | 680–940 ms |

It's a small test: nine starts at the largest size. But all nine were slow.

Then we tried it with our real code. Starting an app without loading our dashboard, billing and ads took the typical first answer from 541 to 296 ms in a test build. Now it's live. Over one day, 408,000 visits in production:

| | Typical | 9 in 10 under |
|---|--:|--:|
| First visit on a new server | 311 ms | 907 ms |
| Every other visit | 128 ms | 427 ms |

The goal is fewer than 1 in 100 visits over a second. We're at 3 in 100 (4 the day before). Not there yet.

## The bug that taught me the most

**One visitor leaving broke the app for the next.** We load an app's code once and share that load with everyone who asks meanwhile. If the visitor who started it closes the tab, Cloudflare stops their request. The load never finishes, with no error at all, and everyone after them on that server waits for something that never comes. Now the next visitor takes it over.

## Blocking a bot shouldn't cost money

One of my MCP servers gets 1.75 million requests a day from a single AI agent platform. It connects, lists the tools, and connects again. None of it is a person.

On a normal Cloudflare account, a firewall rule stops that for free, before any code runs. On Firmkit, every founder's site is a custom hostname on *our* zone, so the firewall is one shared list of five rules. Rules per customer domain are an Enterprise feature.

So we're building it ourselves: founders list what to block in `firmkit.json`, we pack those rules into our five free ones, and whatever doesn't fit is turned away by our own code, at $0.30 per million requests. Vercel gives every project its own rules and doesn't bill what they block.

My one wish for Cloudflare: let a platform like ours block for free, per customer.

## If you build on this too

<ol class="lessons">
<li><strong>Test on a new connection.</strong> A reload shows you the server that's already warm.</li>
<li><strong>Count the slow visits, not the average.</strong> People remember the two seconds.</li>
<li><strong>Give every wait an end and a fallback.</strong> A slightly old answer now beats a fresh one in two seconds.</li>
<li><strong>Never share a promise between requests without <code>waitUntil</code>.</strong> It dies with the request that started it.</li>
<li><strong>Say where an object should live.</strong> The first call decides, and it never moves.</li>
<li><strong>Keep the database everyone shares out of the visit.</strong> That's where one busy app hurts all the others.</li>
</ol>

## Good ideas should thrive

I've been building products for twenty years. Making something people can use was never my problem. Getting it to them was. I know distribution matters, it just doesn't interest me much.

My Cloudflare account had 622 Workers on it. You probably haven't heard of one.

So that's what I hope Firmkit does for me: I think about the idea, and spend less of my time on building, setup and distribution. Setup works today. For distribution, it can send a newsletter and post for you once you say yes. Whether that brings customers, I still have to prove.

So I'm looking for a co-founder who loves exactly the part I don't: distribution, sales and marketing. Someone to get Firmkit to its first hundred paying customers, and then a lot more. If that's you, [tell me](/cofounder).

I'm moving the Workers worth keeping to Firmkit, so every slow page annoys me first. How I move them, step by step: [Moving from Cloudflare to Firmkit](/blog/moving-from-cloudflare-to-firmkit).

It's all [open source](https://github.com/janwilmake/openpolsia), and the [long version](https://github.com/janwilmake/openpolsia/blob/main/research/platform-on-cloudflare.md) has queues, domains, billing and every number. Or give [Firmkit](https://firmkit.ai) to your AI and tell it your idea. Mine took a walk to work.

## Come build with me

<div class="me">
<img src="/jan-wilmake.png" alt="Jan Wilmake" width="144" height="144" loading="lazy" />
<div>
<p>Hi, I'm Jan. Firmkit is my passion, slowly growing into something serious. The walk to work goes to <a href="https://hyre.io">Hyre</a>, where I'm co-founder and head of product. We build AI agents that do the boring work for recruiters, on an MCP server of our own.</p>
<p>We're a small team and we're <a href="https://hyre.io/en/careers">looking for engineers</a>. You'd own the whole product, from a customer's complaint to the release.</p>
<p>If you read this far for fun, <a href="https://x.com/janwilmake">send me something you've built</a>.</p>
</div>
</div>
