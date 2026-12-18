# OpenPolsia / Firmkit

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-janwilmake-openpolsia-87fe2a62/badge.svg)](https://www.tensorblock.co/mcp/servers/github-janwilmake-openpolsia-87fe2a62)

**AI that runs your company while you sleep.** A business normally starts with a host, a database, email and payments: accounts, keys and bills for each, and wiring them together. OpenPolsia (also sold as [Firmkit](https://firmkit.ai): the same product and tools under a second brand) is all of it, already set up, inside Claude.

**[Add to Claude](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Open%20Polsia&connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp#no_universal_links)**, or add `https://openpolsia.com/mcp` as a custom connector. Free to start. Then ask Claude in a chat or in the Code tab. On the Firmkit brand: `https://firmkit.ai/mcp`.

[Pricing](https://openpolsia.com/pricing): companies are free; usage at cost + 10% from a wallet. The fee on sales is 10% of each payment, at least €0.30, Stripe's fees included.

## Guiding principles

Check every feature against these. When two of them conflict, say so and choose on purpose.

1. **Starting a company takes almost no effort.** Give your website or describe an idea in one sentence, and within minutes there's a company with a name, a plan and a live website.
2. **No AI knowledge or online-business experience needed.** No prompts to write, no tools to choose, no jargon. Claude knows what a business needs next and explains it simply.
3. **Runs on the side, about 15 minutes a day.** Claude does the work. The founder stays in control and can step in at any moment, or just watch.
4. **One Google sign-up is enough to get your first revenue.** Don't make founders connect anything they don't need to. OpenPolsia provides the email address, the website, the hosting and payments. Every extra account to create or connect costs founders.
5. **Re-engage founders intelligently.** Bring founders back with a reason: show progress, ask for a decision only they can make, and hand them the small piece of work only they can do (post this text there, approve this offer). Founders never have to wonder whether anything is happening.
6. **Results, not output.** A mission document is output. Visitors, sign-ups and revenue are results. Measure results, show them to the founder and steer by them.
7. **Cheap to try, sustainable to run.** The founder's own Claude does the work. Every API and app cost is measured against revenue (see `/admin/metrics`).

### Why being an MCP server matters

- **Moving in is easy.** The founder's AI can hold our MCP and the old tool's MCP (or API, or export) in the same chat. It reads the site, the customer list, the products and the posts from the other SaaS, and rebuilds them here. A migration is a chat, not a project.
- **What we don't do, another MCP does.** `businessFit` tells the founder early what Firmkit covers and which official MCP server to add for the rest (`/works-with`). The founder keeps working in the same chat.
- **One meeting can be enough.** Starting needs almost no sign-ins (principle 4), so an idea from a conversation can be a live business before the meeting ends. Make it for someone else, then hand it over (`manageTeam` → transfer): the person it's for needs zero sign-ins until they take it. Agencies, friends and advisors can start businesses for others.

### Platform or recipe

Decided 6 Dec 2026. We build a capability into the platform (an MCP tool or an app API) only if at least one of these holds:

1. **Our account.** It needs an account, key or contract only we can hold: Stripe, our email sending domain, OAuth apps for X or LinkedIn, AI providers, domains.
2. **Shared risk.** It puts something shared at risk (email reputation, social platform limits, abuse), so it needs our caps, monitoring and a kill switch.
3. **Money or public.** It moves money or acts in the founder's name in public, so it needs the approval card.
4. **Infrastructure.** An app can't run it itself: scheduled jobs, browser rendering, scheduled posting, sitemaps and IndexNow.

Everything else is a **recipe**. The founder's AI builds it into their app from our primitives (database, files, email from apps, AI in apps, `?ref` analytics), guided by a skill, a template and an eval. Contact forms, chat widgets, waitlists, short links, CRM views and shops are recipes. A recipe moves into the platform only when many companies rebuild it and it often goes wrong or gets risky. Tools that need the founder's account elsewhere stay candidates, at a lower priority. Per tool: research/tools-roi.md (Firmkit company files).

### Skills

Skills are how recipes ship: instructions the founder's AI reads, next to our tools (`skills/`).

1. **One skill per job, not per feature.** "launch", "grow", "add booking". A small recipe is a section of the right skill (like `launch/downloads.md`), not a skill of its own.
2. **Every recipe has a tested template**, so the AI copies working code instead of inventing it.
3. **Every recipe has an eval** that builds it from a plain request and checks it works, so it goes right every time, not once.
4. **Short.** The AI reads a skill each time it uses it; every line costs.

A recipe adds no MCP tool. `socialMedia shareLinks` is the one small exception today (it only builds `?ref` links); it moves into the launch skill when we trim the tool list.

What is left, by owner: TODO.md in the Firmkit company files (OpenPolsia, company "firmkit"). Who it's for and how we talk about it: research/POSITIONING.md (Firmkit company files).

## Develop

- Cloudflare Workers, D1 and Durable Objects; how it fits together: [research/mcp-only.md](research/mcp-only.md). `npm run dev` runs it locally.
- Checks: `npx tsc --noEmit -p .`, `node scripts/check.mjs <suite>`, `node scripts/check-dashboard.mjs`.
- Deploy: apply each new migration by hand (`npx wrangler d1 execute openpolsia-db --remote --file=migrations/<new>.sql`), then `npm run deploy`. It builds the Worker in two parts ([scripts/build-two-files.mjs](scripts/build-two-files.mjs)): what every server starts, and the dashboard, `/mcp` and the rest, loaded when asked for. `npm run deploy:one-file` deploys the same code as one file. [scripts/check-release.mjs](scripts/check-release.mjs) asks a new release before and after a deploy.
- The deployed Worker is minified. Cloudflare maps uncaught errors back to the source; a stack we log ourselves says `<file>.js:1:<column>`. To read one: check out the deployed commit, run `node scripts/build-two-files.mjs`, and look the position up in `dist/<file>.js.map`.

## Run it yourself

The code is the hosted service, so you can run your own copy. You need:

- **A Cloudflare account** on Workers Paid, and `wrangler` (`npm install`). Worker Loaders and Artifacts are Cloudflare betas your account may need access to.
- **Bindings** (`wrangler.json`): D1 `DB` (apply every file in `migrations/`, in order), R2 `FILES`, Durable Objects `COMPANY_DO` and `APP_HOST`, Workers AI `AI`, Images `IMAGES`, Worker Loader `LOADER`, Artifacts `ARTIFACTS`, rate limits `APP_RATE`, `APP_CPU_RATE`, `MEET_RATE` and `SIGNIN_RATE`.
- **Your own domains**: the brands and hosts are in `src/platform/brand.ts` and `src/platform/hosts.ts`, the routes in `wrangler.json`.
- **Required secrets**: `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (sign-in), `RESEND_API_KEY` (all email), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PRICE_COMPANY` (the paid plan).
- **Optional**, each turns on one feature: Stripe Connect keys (payments in apps), `CF_SAAS_TOKEN` + `CF_ZONE_ID` (own domains), `AI_GATEWAY_*` (frontier models in apps), `TWILIO_*` (phone), the social networks' app keys, `TURNSTILE_*`, `OUTREACH_HASH_KEY`, `MICROSOFT_CLIENT_ID` + `MICROSOFT_CLIENT_SECRET` (Sign in with Microsoft; an Entra app, see `types.ts`). Every one is described in `src/platform/types.ts` (`Env`); unset, the feature says it isn't available.

What doesn't come with the code: our accounts and approvals. Ads run on our ad accounts; email sends from our domain and its reputation (bring your own Resend domain); domain sales, phone (Twilio's business profile), Stripe Connect and each social network need your own account and their review; the store listings are ours.

Listed on [Glama](https://glama.ai/mcp/connectors/cc.firmkit/firmkit) and the [official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=cc.firmkit/firmkit) (`cc.firmkit/firmkit`).

AGPL-3.0-only, see [LICENSE](LICENSE). Companies own what they make on it.
