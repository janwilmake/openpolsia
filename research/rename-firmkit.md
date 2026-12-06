# Rename: OpenPolsia becomes Firmkit

Plan of 6 December 2026. Not started: OpenPolsia still gets 5 or more sign-ups a day from people looking for Polsia, so the switch waits. This file is what to do, in order, when it happens.

## Domains

| Now | After | What it serves |
|---|---|---|
| openpolsia.com | **firmkit.cc** | Site, MCP (`/mcp`), OAuth, `repos.`, `stripe.` |
| openpolsia.app | **firmkit.cloud** | Apps (`acme.firmkit.cloud`, `shop--acme.firmkit.cloud`) and company mail (`acme@firmkit.cloud`) |
| (later) | **firmkit.ai** | The website, once bought (about $160). `firmkit.cc/mcp` stays the MCP address, so nobody reconnects twice |

firmkit.com, .co and .app are taken; .cc, .cloud, .ai, .dev, .sh, .so, .biz and .run were free on 6 Dec.

The apps domain stays a separate registrable domain, so apps can't read the site's cookies. Add firmkit.cloud to the Public Suffix List, so apps can't read each other's cookies either (a PR to github.com/publicsuffix/list; it takes weeks, so file it early).

## What never moves

These keep working on the old names forever, because people and other systems hold them:

- **`openpolsia.com/mcp` and the OAuth endpoints.** Every connected Claude stores this URL. Same worker, same grants.
- **`fallback.openpolsia.com`.** Customers' own domains point their CNAME at it (Cloudflare for SaaS). Moving it means every customer changes DNS.
- **`<slug>@openpolsia.app`.** Keeps receiving mail; customers and services know these addresses.
- **`<slug>.openpolsia.app`.** Answers or redirects to the new address, so links in the wild keep working.
- **Stripe webhook endpoints** on openpolsia.com. New ones can be added next to them.
- **`openpolsia.json`** in apps. Read both it and `firmkit.json`.
- **Internal names:** the worker name, D1 database, R2 buckets, KV namespaces. Renaming them gains nothing.

## Steps

### 0. Now, invisible

- Buy firmkit.cc and firmkit.cloud (Jan, in Cloudflare). firmkit.ai later.
- Reserve the handles: GitHub org `firmkit`, X, npm, and the name in the official MCP Registry namespace.
- Measure where sign-ups come from: the referrer and first landing page at sign-up, so the switch can be timed on data instead of a guess.
- Check the trademark for Firmkit (EUIPO, USPTO), classes 9 and 42.

### 1. Both names work (one PR, no visible change)

Done on 6 Dec 2026 (PR "Firmkit: second brand on firmkit.cc and firmkit.cloud"), as a second brand next to OpenPolsia: `src/brand.ts`, a brand per user and company (migration 0047). Mail per brand followed (PR "Mail per brand"): a Firmkit founder gets mail from noreply@firmkit.cc, a Firmkit company sends from `<slug>@firmkit.cloud`, and every company receives on both `<slug>@openpolsia.app` and `<slug>@firmkit.cloud`.

- The worker answers on both domains: routes and custom domains for firmkit.cc and firmkit.cloud in `wrangler.json`.
- One place for the brand: the product name, the site domain and the apps domain come from config, not from the 150 files that mention openpolsia. Pages, emails, tool texts, server instructions, skills and the consent page read from it.
- OAuth: the issuer and metadata follow the host the client used, so old and new connectors both validate.
- Mail: send from firmkit.cloud too. Set up SPF, DKIM and DMARC, and warm the domain before it carries all mail.
- Apps: `<slug>.firmkit.cloud` serves the same app as `<slug>.openpolsia.app`.
- Tests for each of these on both names.

### 2. The switch (one day)

- The brand config flips to Firmkit, firmkit.cc and firmkit.cloud.
- New companies get `<slug>.firmkit.cloud` and `<slug>@firmkit.cloud`. Existing companies keep their old addresses working, and the new ones are added.
- openpolsia.com shows one page: "OpenPolsia is now Firmkit. The open-source Polsia alternative", with Add to Claude pointing to firmkit.cc. It stays a page, not a redirect, so searches for openpolsia still land somewhere that explains it. `/mcp`, OAuth, `repos.`, `stripe.` and `fallback.` keep working underneath.
- The GitHub repo becomes `firmkit` (GitHub redirects the old URL).
- Stripe: the Connect platform's display name, and the statement descriptor if it names OpenPolsia.
- Existing founders: an email about the new name. Jan decides and sends it.
- README, pricing, terms and privacy name Firmkit. Legal text names the company that runs it, not the old brand.

### 3. The stores

Submit only after the switch: listings are hard to rename, and a name with another company's brand in it (Polsia) is a likely refusal in Claude's and ChatGPT's reviews. Order and requirements are in `company-mcp-strategy.md`. Listings use `https://firmkit.cc/mcp`.

### 4. Later: firmkit.ai

The website moves to firmkit.ai; firmkit.cc redirects its pages there, but `firmkit.cc/mcp` stays the MCP address.

## When to switch

The choice is between the Polsia search traffic and the stores:

- **The cost of waiting:** no store listings. Step 1 of the strategy waits, and every week of listings is where Postiz got its growth.
- **The cost of switching:** some of the 5+ a day come from "polsia" searches. The openpolsia.com page keeps part of them.

Suggested trigger, whichever comes first:
- the app views render in Claude and live Stripe waits for approval, so the stores are ready to submit to;
- sign-up data (step 0) shows how much comes from Polsia searches;
- 15 January 2027.

Steps 0 and 1 can be done before then, so the switch itself is a config change.
