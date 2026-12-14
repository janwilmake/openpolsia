---
title: Moving from Cloudflare to Firmkit
date: 2026-12-14
author: Jan Wilmake
author_url: https://x.com/janwilmake
author_role: Co-founder - Head of Product & AI
author_org: Hyre.io
author_org_url: https://hyre.io
author_photo: /jan-wilmake.png
summary: I moved my own Cloudflare Workers into Firmkit companies, one hostname at a time, with their data. What was worth moving, how the data and domains moved, and what went wrong.
---

I had Workers on my own Cloudflare account and wanted them in companies on Firmkit, each with a domain, email, payments and a repo, all run from my AI. This is how that went.

Firmkit runs on Cloudflare, so the code mostly moved as it was. Most of the work was checking. ([How it works inside](/blog/we-built-cloudflare-on-top-of-cloudflare).)

The steps and the full comparison: [/cloudflare](/cloudflare).

## First: what's worth moving

My account had 622 Workers. I checked a month of traffic on each:

| | Workers |
|---|--:|
| Retired: no real visitors, only bots and scanners | 415 |
| To move | 196 |
| Staying on Cloudflare for now | 10 |

Check before you move. Most of mine were demos nobody used.

## Data: the objects export themselves

KV, R2 and D1 copy straight over. Durable Objects are harder, because Cloudflare has no API to read their storage from outside.

So you add a small kit, [firmkit-move](https://github.com/janwilmake/openpolsia/tree/main/packages/firmkit-move), to the old Worker, and each object exports itself:

{{diagram:move-kit}}

## The switch

Two habits make it safe:

- **Certificate first.** In move mode, `setupDomain` gets the certificate while the old Worker is still serving. Before I did this, each switch had 45 to 75 seconds of errors.
- **One hostname at a time, with a probe running.** That's a request every few seconds through public DNS. If more fail than you allow, undo the switch first, then look into it.

{{diagram:domain-switch}}

## What I learned

1. **The deployed code is the truth.** For several Workers, GitHub didn't match what was deployed. Move the deployed bundle, and compare every file byte for byte with the live site.
2. **Pick one main address.** On Cloudflare, www and the bare domain both answered 200. On Firmkit, one is the main address and the other redirects to it (301, path and query kept). My first try made www the main one, so check `domainStatus` (steps).
3. **Your zone's firewall rules stop working.** Once a hostname points at Firmkit, rules on your own zone don't see its traffic. Put them in the app as `"block"` in `firmkit.json` (header, user agent, country, path or IP). After my MCP server moved, the rules blocked about 550 requests a minute. About 20 a minute got through to the app, against about 1,800 on Cloudflare before.
4. **Bots cost more after a move.** One site gets about 190 million requests a month, 97% of them from a scraper. Before our optimizations, I estimated it at $197 to $215 a month on Firmkit, against $112 to $131 on Cloudflare. Block bots first.
5. **List your objects first.** One Worker had 25,883 Durable Objects. Only 9 had a name the code uses, and together they held 36 rows. I imported those 9 by name.
6. **Secrets can't be read back.** Paste each one into a one-time link, or let the kit send them server to server. Add them before you deploy: a deploy is refused while a secret it needs is missing.
7. **Copy many small files slowly.** Every file goes into one list that all companies share. My first copy of about 248,000 small pages, at 100 a second, overloaded it, and other founders' sites got errors. Each company's copying is paced now. The number of files is what hurts, not the size: 75 GB in 17,481 files took 20 minutes.
8. **Don't copy a cache.** A 150 MB KV cache started empty and filled itself again.
9. **Stop the old cron at the switch.** If you don't, it runs twice.
10. **Know the limits.** An app can be up to 10 MB and 300 files, with 1 second of CPU a request (5 for paying companies). I resized one 1.8 MB image to 967 KB and moved a 10.7 MB GIF out. Of about 260 of my Worker repos, 204 deploy as they are.
11. **Delete only after 7 clean days.** Export KV to a file first. Keep GitHub repos with more than 3 stars, because people link to them. Firmkit has a full copy anyway.
12. **A deleted queue still bills.** I deleted a queue whose consumer was already gone. Cloudflare kept billing about 4.7 million operations a day while its roughly 225 million leftover messages expired one by one: about $1.90 a day. Support gave a small one-off credit, and their engineers are looking at it. Drain or purge a queue before you delete it.

## Try it

[Get started](/start), connect Firmkit to your AI, and say: "Move my Cloudflare Worker X to Firmkit." It starts with the inventory and asks you before each switch.

The steps your AI follows are in [the docs](https://github.com/janwilmake/openpolsia/blob/main/skills/start-my-business/apps.md), and all of it is [open source](https://github.com/janwilmake/openpolsia).

<div class="me">
<img src="/jan-wilmake.png" alt="Jan Wilmake" width="144" height="144" loading="lazy" />
<div>
<p>Hi, I'm Jan. I build Firmkit, and I'm co-founder and head of product at <a href="https://hyre.io">Hyre</a>, where we build AI agents for recruiters. We're <a href="https://hyre.io/en/careers">looking for engineers</a>.</p>
<p>Moved a Worker, or got stuck halfway? <a href="https://x.com/janwilmake">Tell me</a>.</p>
</div>
</div>
