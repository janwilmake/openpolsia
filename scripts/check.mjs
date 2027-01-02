// Runs one set of checks in Node (no Cloudflare or AI provider needed):
//   node scripts/check.mjs <name>      (npm run check:<name>)
// Bundles the set's scripts/<test>.ts with esbuild and runs each in its own
// process, with Node's built-in SQLite standing in for D1 and the Durable
// Objects' databases. What each test covers is said at its top.
// The dashboard's checks are different (no bundle of the Workers code):
// scripts/check-dashboard.mjs.
import { build } from "esbuild";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS = {
  admin: ["admin-test", "admin-audit-test", "admin-onboarding-test", "admin-notes-test"], // admin-audit-test: every admin route writes admin_audit, one company's data also its activity (a check on admin.ts's source)
  "admin-audit": ["admin-audit-test"], // also in admin
  "admin-onboarding": ["admin-onboarding-test"], // /admin/onboarding (pages/admin-onboarding.ts): who signs up, what the research found, where they stand; the write's checks, escaping, filters, CSP, audit; also in admin
  "admin-notes": ["admin-notes-test"], // the admins' emails about one person (admin-notes.ts, admin-card.ts): a new sign-up's card by the cron with the AI they tapped, a first number after it, each new AI connection (never ours), a founder researched (new, or its finding or next changed); our look, a text part, once each; /admin/onboarding/<id>; also in admin
  analytics: ["analytics-test"],
  gsc: ["gsc-test"], // Google Search Console for founders' domains (analytics/gsc.ts): the JWT with a test key, the pool and its 80% warning, the TXT record in our DNS or the founder's steps, sites.add and the sitemap, the daily pull, getAnalytics' search, never another company's data, move and removal, quotas (Google, Cloudflare and DNS faked)
  "app-auth": ["app-auth-test", "call-app-test", "app-company-test"], // Sign-in for apps ("auth": true): the broker, Google and Microsoft mocked, the token at the gateway, the helper end to end, email links, getUser's team; call-app-test: callApp, the founder signed in by the agent's proof; app-company-test: env.COMPANY
  "app-company": ["app-company-test"], // env.COMPANY of apps with "auth" (app-company.ts, app-company-run.ts): who acts (session, agent's proof; owner, admin, member, stranger, forged, another app, environment or company), a removal at once, writes only from the app's own pages, the reads, the writes with the MCP's trash, mark, note and activity, file links bound to the person; also in app-auth
  "call-app": ["call-app-test"], // callApp (app-call.ts): the agent's proof (forged, stripped, another company, app or env, expired), allowed(), the caller's team, the POST rule, the tool's caps, limits and untrusted wrapping; also in app-auth
  "app-build": ["app-build-test"], // TypeScript and npm packages in worker apps (app-build.ts), esm.sh faked; OP_LIVE_NPM=1 adds the real esm.sh
  "app-build-survey": ["app-build-survey"], // not a check: deployApp over a folder of worker repos (OP_SURVEY_DIR), a table of what fails and why
  "next-step-eval": ["next-step-eval"], // not a check: a real model (claude -p) as the founder's Claude ends with the one next step the platform gives it, per founder state (OP_MODEL, OP_RUNS, OP_ONLY)
  "setup-plan-eval": ["setup-plan-eval"], // not a check: a real model (claude -p) as the founder's Claude at the end of the interview writes the setup plan (setup-plan.ts) for eleven kinds of business against a stand-in server with /mcp/latest's instructions and tools; each plan valid, what the business needs early, nothing it has elsewhere (OP_MODEL, OP_RUNS, OP_ONLY)
  "setup-reminder-eval": ["setup-reminder-eval"], // not a check: a real model (claude -p) as the founder's Claude, two turns of one chat: the request done and the setup still open said once, with the /connect link, not in the second answer (OP_MODEL, OP_RUNS, OP_ONLY)
  "queue-sim": ["queue-sim"], // not a check: the queue shard curve of prototypes/queue-bench simulated on a runtime's queue code (OP_RUNTIME, OP_Q, OP_RATE, OP_SECS)
  "app-wrangler": ["app-wrangler-test", "app-bindings-test", "app-d1-test", "app-queues-test", "do-import-test"], // a Cloudflare Worker repo as it is: wrangler assets, Durable Object bindings, vars, "redirect", IndexNow and the own domain; app-bindings-test: KV namespaces, R2 buckets on env.FILES, cron triggers; app-d1-test: D1 databases (the D1 API on one SQLite per binding) and importAppData from "d1"; app-queues-test: queues (producers, consumers, retries, the dead-letter queue); do-import-test: the move kit on the old worker, Durable Object data and secrets moved here
  "app-cpu": ["app-cpu-test", "app-tail-workerd-test"], // an app's own limits.cpu_ms on every path, what its log says when stopped
  "app-queues": ["app-queues-test"], // also in app-wrangler
  "app-bindings": ["app-bindings-test"], // KV, R2, wrangler crons, importAppData pages and bulk jobs; also in app-wrangler
  "app-d1": ["app-d1-test", "d1-workerd-test"], // D1 databases: the D1 API on one SQLite per binding, importAppData from "d1" (app-d1-test, also in app-wrangler) and d1-workerd (below): both, for npm run check:app-d1
  "d1-workerd": ["d1-workerd-test"], // the D1 API side by side with Miniflare's real D1, and the kit's D1 route on it, in workerd (headless)
  "do-import-workerd": ["do-import-workerd-test"], // the import's schema checks and MOVE_IMPORT_OP's phases in workerd itself (Miniflare, headless)
  "firmkit-move": ["packages/firmkit-move"], // the move kit's npm package, its own tests in workerd (Miniflare): the token, the export pages and types, the digest, the freeze, secrets only to Firmkit's sites
  "do-import": ["do-import-test"], // the move kit (packages/firmkit-move) run as the old worker; importAppData from "durable-object" (do-import.ts): names, ids, pages, the delta, the checks, the token, the freeze, the secrets' handoff, Cloudflare's listing; also in app-wrangler
  "app-crons": ["app-crons-test"],
  "app-edge": ["app-edge-test", "app-seo-test", "seo-reach-test"], // app-seo-test: robots.txt, sitemap.xml, noindex, canonical, IndexNow, the page check; seo-reach-test: missing pages, redirects, llms.txt, AI crawlers
  "app-host": ["app-host-test"],
  "app-entry": ["app-entry-test"], // "entry": "default": with class App, the default export answers at the edge and reaches the same App "main" (same data) through env.OBJECTS.App; the platform's checks first, queries, scripts and crons on App "main", isolation, the cache in front and ctx.cache.purge()
  retention: ["retention-test"], // one-time tokens and the retention list (one-time.ts, retention-list.ts): every table with expires_at accounted for, no new token table outside one_time, each entry's SQL on the real schema and its keep, one use bound to person and connection, the ads sign-in state
  parts: ["parts-test"], // the parts count of a PR (parts.mjs, the "Fewer parts" comment): paths, functions, lines, D1 tables and the before/after table on two small trees; this repo's own numbers, its MCP tools found
  "plugin-skills": ["plugin-skills-test"], // the stores' plugin (firmkit-ai/firmkit-agent) can be made from skills/ (plugin-skills.mjs): every edit finds its text, no file fetches instructions
  "check-temp": ["check-temp-test"], // this runner leaves no temp folder behind: a set that passes, fails, crashes, is stopped (Ctrl-C, SIGTERM) or leaves a process that still writes
  "check-release": ["check-release-test"], // the check around a deploy (check-release.mjs) against a pretended Cloudflare: 0% of the traffic, which release answered, the old one back after
  "two-files": ["two-files-test"], // The Worker in its two parts as deployed (build-two-files.mjs), in workerd: a company, a website and an app made by an agent; the same data with a second part that throws at its top (only the dashboard and /mcp fail, also for a company that was asleep); then back to one file
  "app-part": ["app-part-test"], // what serving an app loads: apart from the dashboard, billing, ads and npm packages, under a size
  "app-near": ["app-near-test", "app-near-workerd-test", "app-timing-workerd-test"], // apps from near the visitor (APP_NEAR): copies of code and files in KV (app-copies.ts) and the record per region (app-region.ts): deploys, turned off, a region or KV that is down, encryption, secrets, the switch; app-near-workerd: the region's object and the copies in workerd itself
  "app-stores": ["app-stores-workerd-test"], // KV namespaces and D1 databases without the app's code (app-stores.ts), in workerd itself: data from before, deploys, other runtimes, queues
  "app-cache": ["app-front-test", "app-cache-workerd-test", "app-files-cache-test"], // the cache in front of an app (cache.enabled) and the Cache API (caches): whose an entry is, what is never stored, purge, deploys, turned off, logs and metering; app-cache-workerd: the app's caches in workerd itself; app-files-cache: below
  "app-files-cache": ["app-files-cache-test"], // how browsers keep an app's files (file-tag.ts): asked again each time, an ETag, a 304 (static apps, assets folders, env.ASSETS, images, serveFiles), a new ETag only for what a deploy changed, the app's own headers win; also in app-cache
  "app-gateway": ["app-gateway-test", "app-gateway-workerd-test", "dropped-request-workerd-test"], // an app's fetch() through AppGateway, like a Worker's subrequest: no timeout of ours, the body streamed up to 100 MiB (413 past it), the answer streamed; blocked hosts, the daily limit, metering, redirects; app-gateway-workerd: the body past the cap in workerd itself; dropped-request-workerd: what a request that went away leaves behind in the isolate (an app's files and code, file pacing, the shared reads)
  "app-storage": ["app-storage-workerd-test"], // what an app's Durable Object may use of ctx.storage (__lockStorage), in workerd itself: point-in-time recovery throws on the current runtime, also with the built-ins replaced first; also in app-runtimes
  "app-runtimes": ["app-runtimes-test", "app-storage-workerd-test"], // app runtimes (runtimes/index.ts): the frozen files, each one's sandbox as recorded (runtimes/sandboxes.json), a version pinned to its runtime, deploys, upgradeRuntime, insecure runtimes, the basic app suite on every kept runtime
  "app-rows": ["app-rows-test", "held-writes-test"], // rows a visit writes in the company's object, counted by workerd
  "app-logs": ["app-logs-test"],
  "app-mail": ["app-mail-test", "outreach-test", "mail-record-test"], // mail-record-test: how well each company's email arrives, its copy in D1, the steps; outreach-test: cold outreach (outreach.ts), its caps, opt-out, replies, the webhook guard
  outreach: ["outreach-test"],
  "app-platform": ["app-platform-test"], // env.AI, env.BROWSER, screenshotPage (mocked Workers AI and Browser Rendering)
  "app-places": ["app-places-test"], // Google for apps (mocked): Places API (New) with the placeholder key (app-places.ts, app-places-api.ts): only its own app, only Places, the SKU from the field mask, the day, the budget's hold at Google's price + 10%, the card, the minute, the key never leaked; PageSpeed Insights after promoteApp (app-pagespeed.ts), once a day, in testApp, promoteApp and getAnalytics
  "ai-zdr": ["ai-zdr-test"], // EU companies' calls to other makers' models (app-ai-zdr.ts): those that offer zero data retention only through the gateway that has it on, else refused and nothing sent; the others as before; the daily email; the proof script on a played gateway
  "ai-zdr-proof": ["ai-zdr-proof"], // not a check: does Cloudflare read the gateway's zdr setting; says its cost, and with OP_ZDR_PROOF=go calls it for real (research/ai-zdr.md)
  "app-ai-api": ["app-ai-api-test"], // streaming, tools and the openai, @anthropic-ai/sdk and ai-sdk libraries on apps' AI (app-ai-api.ts): the libraries unchanged, the providers' streams played; metering when a visitor leaves or a stream breaks; the budget's holds
  "app-scripts": ["app-scripts-test"],
  "secret-levels": ["secret-levels-test", "secret-open-link-test"], // secret-open-link-test: links anyone can use once (uploadSecretLink open), who may use a signed-in one, the former site; secrets on the account, the company or one app (secrets.ts): precedence, who the account level reaches, a handover, moveSecret, masking, an app's move, the page's card
  calendars: ["calendars-test"], // people's own calendars (capabilities/calendar): .ics, connecting Google, Microsoft and CalDAV (played), one grouped calendar, adding, what each company gets, the tools, an app's door
  booking: ["booking-test"], // the add-booking skill's app template, deployed and run
  "business-fit": ["business-fit-test"], // the gap map, the businessFit tool, its records, the admin table (D1 on SQLite)
  "client-work": ["client-work-test"], // the client-work skill's templates (login, CMS, review box, proposals, portal), deployed and run
  domains: ["domain-flow-test", "domain-hosts-test", "wildcard-claim-test"], // real DNS, so it needs internet; domain-hosts-test: several hostnames on one app (also alone); wildcard-claim-test (also alone)
  "wildcard-claims": ["wildcard-claim-test"], // another company's "*" that isn't live yet or waits for its TXT (security review D1): the TXT proof for every name under it (connectDomain, an app's users' own: app-user-domains-test), "*.<zone>" in the history at the tick, a proven zone releasing others' unproven names (DNS and Cloudflare faked)
  "app-user-domains": ["app-user-domains-test"], // an app's own users bring their own domain ("domains": true, app-user-domains.ts): Cloudflare's API through the real AppGateway, isolation between apps and companies (ids, path tricks, zones, methods), refusals, the daily limit, the daily charge, the 7-day cleanup, the switch off, move, delete, the admin, the founder's list (Cloudflare and DNS faked)
  "domain-hosts": ["domain-hosts-test"], // several hostnames on one app environment: GET and POST on each through the real worker, the main address for links, primary, removal, the move tool, another company's hostname, migration 0110 (Cloudflare faked)
  "domain-proxy": ["domain-proxy-test"], // connected hostnames behind Cloudflare's proxy: our own zones set to DNS only, no wrong emails or release, the DNS copy (Cloudflare, DNS and Resend mocked)
  "form-look": ["form-look-test"], // the domain page, the ads confirm page and the DPA card in the form look (form-page.ts): what each says, asks and posts, in every state, as before
  "domain-sales": ["domain-sales-test"], // domains bought here: Cloudflare's Registrar API, Stripe, Resend and DNS mocked
  openprovider: ["openprovider-test"], // .nl domains (openprovider.ts, domain-openprovider.ts; the API faked): moving one in (DNS here first, the code never stored, no answer, refusals), the registrar picked by ending, paid renewals carried out once, transfer out
  "host-lookup": ["host-lookup-test", "host-near-test"], // which app an address is, in one trip to D1 (host-lookup.ts): every kind of address the same as one table after the other, removed, moved, trials, D1 failing or slow; host-near-test: known near the visitor (host-near.ts) before D1 answers, and never longer than without it
  catchall: ["catchall-test"], // the catch-all (every subdomain to one app): the edge forward's signature, ownership, the route and * record (Cloudflare mocked), routing through the real worker, removal, the tools and the page
  "domain-progress": ["domain-progress-test"], // the domain steps view's status shape (domain-progress.ts): a path per way a domain is set up (bought, moved, DNS at a provider, subdomain, preview, none), each step done, waiting (who, what) or a problem; when email starts by itself (never over MX elsewhere, not on a new domain's first day, the card, Resend's slots); each step's time; the view on domainSteps only
  "mail-dns": ["mail-dns-test"], // the right mail records of a company's email domain (mail-dns.ts): a moved zone's leftovers (DMARC CNAME, SPF) put right, a zone not ours advice only, a founder's p=reject kept, ours tightened later, a new domain's first day, the checks in the domain steps (Cloudflare, DNS and RDAP faked)
  "dns-move": ["dns-move-test"], // Use Firmkit DNS: the zone made, the public records copied, the nameservers, activation by the cron, takeover only with the TXT proof (Cloudflare and DNS-over-HTTPS mocked)
  files: ["files-test", "doc-files-test", "large-copy-test", "company-region-test"], // large-copy-test: a file of gigabytes to the trash and back, copied, moved to another company, with buckets that refuse to stream it (copy-object.ts); doc-files-test: the documents' images, fonts, PDFs and audio as company files in R2 (doc-files.ts): paths, deployApp, the move of the base64 documents from before and its cron switch, the trash, a move
  "db-read-only": ["db-read-only-test", "db-read-only-workerd-test"], // the platform's D1 read-only while it is copied (db-read-only.ts, DB_READ_ONLY): which SQL writes (the source's own), reads as before, every write refused with the message and reaching nothing, never a throw at prepare(), regionEnv and the switch, the 503; workerd: real D1 statements, batch and exec, the switch in a Durable Object's env; also in company-region
  "d1-move-eu": ["d1-move-eu-test"], // the SQL side of scripts/d1-move-eu.sh (d1-move-eu.mjs) on Miniflare's D1: splitting SQL, what D1 refuses on import taken out, triggers last, rows over 100 KB in pieces, the counts and their comparison; a round trip of every migration with rows exported, prepared, imported and exported again byte for byte; the shell script never deletes and hides wrangler's links
  "outside-eu": ["outside-eu-test"], // an EU company's block of AI and phone outside the EU (outside-eu.ts, outside-eu-switch.ts, migration 0218): they work until the owner blocks them; blocked, every path refuses (apps' AI, readFile's images, meetings and captions, phone, texts, WhatsApp, paperwork); other companies never read; before the migration, a failed read; the card on the company page (the owner only, what stops, the passkey for off), the old address; no copy of the old rule left; the count query; also in company-region
  "company-region": ["company-region-test", "company-region-workerd-test", "outside-eu-test", "db-read-only-test", "db-read-only-workerd-test"], // companies in the EU (company-region.ts, region-files.ts, company-place.ts): the region list and its cache, a move stopping calls, never the default for an EU company, companyDo's stub, new companies of founders in Europe, the trash, apps' objects, files per bucket, the source (no other way to a company's object, every entry point routes its files) and wrangler.json; workerd: real stubs, D1 and R2 (jurisdiction() faked: workerd has none). company-region-test also in files
  "file-index": ["file-index-test"], // the files' index in each company's object (file-index.ts): the object deciding, its totals written to D1's file_total (also after a failed write, when it wakes), the same numbers as D1's old triggers, the admin's reconcile, a deleted company, reconcile, a copy to another company
  funnel: ["paywall-test"], // free -> trial -> paid: the paywall helper and each tool's marker, the admin reports' client name, sign-ups on static sites
  "mail-domain": ["mail-domain-test", "app-email-test", "app-email-workerd-test", "platform-mail-test", "forwarded-mail-test", "mailbox-test"], // mailbox-test: threads, our answers' headers (email/mailbox.ts);  forwarded-mail-test: someone else's text in the founder's mail (quoted-mail.ts) between untrusted markers, the founder's own words not; app-email-test: mail to an app (the action app), from the webhook to its email handler or the inbox; app-email-workerd-test: the same handler shapes in workerd itself; platform-mail-test: our own mail through Cloudflare, Resend as the fallback
  meetings: ["meetings-test"], // the add-meetings skill's app template, deployed and run
  meet: ["meet-test"], // calls in apps: env.MEET (a proxy to RealtimeKit, faked), its webhooks, metering, files, notes, delivery to apps
  mcp: ["mcp-test", "paywall-test", "social-test", "social-meta-test", "social-mastodon-test", "social-more-test", "social-gbp-test", "social-posts-test", "social-video-test", "video-press-test", "social-team-test", "social-link-test", "personal-socials-test", "social-inbox-test", "social-meta-inbox-test", "unipile-test", "social-retention-test", "xchat-test", "x-engagement-test", "x-costs-test"], // the real worker, D1 on SQLite, the official MCP SDK client; social posting
  move: ["move-test"], // the move to Claude: the real worker and CompanyDO, D1 on SQLite
  "phone-ireland": ["phone-ireland-test"], // also in phone
  "delete-company": ["delete-company-test"], // deleting a company with a bought domain or a phone number (delete-keeps.ts): the choice, the move before it (also the move tool's kind "phone"), failures, retries, calls during a move, money, two clicks, what a restore doesn't undo waits for the founder's passkey (/approvals) (Twilio, Cloudflare and Resend faked)
  "move-company": ["company-move-test", "company-move-many-test", "company-move-late-test"], // the move tool (mcp-move.ts): an app between two fake companies of one owner (data, full-text tables, KV, files, secrets, crons, the freeze, a failure), the domain kind in domain-sales, the repo kind in repos
  "first-run": ["first-run-test"], // the first run (first-run.ts): /start.md on both brands, the interview page and its two buttons, the pasted plan (/start/plan), what their AI is told, the admins' view and numbers; also in start
  start: ["start-test", "waiting-test", "first-run-test"], // first-run-test: above; waiting-test: who is on the waiting list, its page and the dashboard, their links, the welcome and the notes; start-test: the landing page and the start flow (/start): the questions, the answer kept over sign-in, which AI, the install steps, connected, going on where someone stopped, the counts, the strings of every language
  newsletter: ["newsletter-test"], // the list: double opt-in, Turnstile, unsubscribe, sendToList's card, the first slice, batches, caps, breaker
  "old-plan": ["old-plan-test"], // the old Company plan is gone: what its subscription, invoices, refunds and disputes still send gets 200, changes nothing and credits no wallet
  reconcile: ["reconcile-test"],
  seo: ["app-seo-test", "seo-reach-test"], // also in app-edge
  "seo-reach": ["seo-reach-test"], // missing pages (404s people got, where from), "redirects" in openpolsia.json (301 before the app, query kept, prefixes, checked at deploy, named by testApp and promoteApp), llms.txt, AI crawler visits per crawler; also in app-edge and seo
  "large-upload": ["large-upload-test"], // large uploads (mcp-upload-large.ts, r2-presign.ts): the signer against AWS's SigV4 example and an independent PUT vector, /sign's limits paid and without a card (two at once, a share given back), apps/ and documents refused, links to staging and /done adopting (the trash then, a large file copied by R2; what others write at a path never touched), indexing, billing and metering once, the cron's pass, order and close (revoked links save nothing, late PUTs swept unsaved), a refused /sign leaving the link usable; the one shell command run for real with sh and zsh; paying lifts the per-file and daily caps; the real worker, D1 on SQLite
  "repo-public": ["repo-public-test"], // the agent's setRepoPublic: both ways, only the named company's repo, an admin's, in the activity (and the page's switch); the real worker, D1 on SQLite
  "app-provenance": ["app-provenance-test"], // App Provenance ("source": "public"): one commit per live version in the app's own public repo, the in-toto statement in a DSSE envelope (checked by the spec's own verify.js), no key = nothing unsigned, the secrets refusal, Link rel="provenance", the page; real git, fake Artifacts
  repos: ["repos-host-test", "repo-import-test", "repos-eu-scripts-test"], // repos-eu-scripts-test: opadmin.sh repos-eu and prove-eu-repos.sh against a made-up platform; repo-import-test: importRepo (url, bundle), repoPushLink and the branch sync, on real git (git upload-pack/receive-pack)
  "repo-diagrams": ["repo-diagrams-test", "repo-diagrams-browser-test"], // Mermaid diagrams on the repo pages (repo-diagrams-browser-test: the vendored Mermaid in headless Chrome, hostile diagrams ask for nothing): the marked ```mermaid block (escaped, capped), Mermaid and the drawing script only where needed (nonce, integrity, our origin), the CSP, the vendored file and the assets binding, the drawing script on a fake DOM
  sites: ["sites-domain-test"],
  "social-inbox": ["social-inbox-test"], // the social inbox (social/inbox.ts): ingest and dedup, Bluesky, Mastodon, Telegram (its webhook) and X read and answered (mocked), socialInbox and replySocial, DM windows, caps, the approval card, a colleague's approval, the cron; also in social and mcp
  xchat: ["xchat-test"], // X DMs (inbox-x-dm.ts) with X's real encryption kit (src/vendor/chat-xdk) and made-up people, X mocked: off without its keys, read, answered, a chat from before the connection, X's refusals, caps, renewed tokens, and the kit in workerd; also in social and mcp
  "social-inbox-meta": ["social-meta-inbox-test"], // the social inbox on Instagram, Facebook and Threads (social-meta-inbox.ts): the webhook (verification, signature, mapping, dedup), DMs in the 24 hours, private replies once, replies, subscribe on connect, migration 0142 missing; also in social and mcp
  "social-retention": ["social-retention-test"], // the one rule for data read from social networks (social-retention.ts): 30 days for messages, numbers and quotes; a disconnect's data gone within 24 hours (the forget kept and retried by the cron, the admins told), Unipile, WhatsApp, a replaced account, the trash; Meta's data deletion callback (signature, answer, status page); also in social and mcp
  unipile: ["unipile-test"], // the founder's own accounts through Unipile (unipile.ts): the warning and its tick, the hosted sign-in, the notify URL and webhooks (their secrets), the inbox's providers, caps, post cards, the monthly fee and its stop (Unipile mocked; also in social and mcp)
  "social-team": ["social-team-test"], // also in social and mcp // the real worker with a fake D1
  "personal-socials": ["personal-socials-test"], // a person's own social accounts (social/personal.ts): connected once, usable in every company they are in, whose an account is, one renewal and one limit, the record on /account, leaving, disconnecting, deleting; also in social and mcp
  "social-link": ["social-link-test"], // the social link (social-link.ts): one page per founder where a contributor connects the businesses' accounts, the founder's emails; also in social and mcp
  social: ["social-test", "social-meta-test", "social-mastodon-test", "social-more-test", "social-gbp-test", "social-posts-test", "social-video-test", "video-press-test", "social-team-test", "social-link-test", "personal-socials-test", "social-inbox-test", "social-meta-inbox-test", "unipile-test", "social-retention-test", "xchat-test", "x-engagement-test", "x-costs-test"], // LinkedIn (profile and company page), X, Bluesky, TikTok, Threads, Instagram, Facebook, Mastodon, YouTube, Reddit, Pinterest, Telegram, Discord and Google Business Profile mocked (also in mcp)
  "x-costs": ["x-costs-test"], // what X costs, from the wallet (x-price.ts, x-costs.ts), X mocked, the date set: prices to the micro-dollar, before and after the start date, refused, cut off, twice, an empty wallet at the approval and the planned time, two at once, several companies, the inbox's monthly most, the pages' prices; also in social and mcp
  "x-engagement": ["x-engagement-test"], // who liked and reposted an X post (x-engagement.ts), X mocked: the scopes asked, one page of each, the people as outside text, a connection from before like.read (its scopes, X's 403), X's errors as one line, whose connection, the day's reads; also in social and mcp
  "social-gbp": ["social-gbp-test"], // Google Business Profile: sign-in and the location, reviews in the inbox, replies, updates (also in social and mcp)
  stripe: ["stripe-test", "stripe-onboarding-reminder-test", "stripe-confirm-reminder-test"], // also the reminder to finish live onboarding, and the one about a live write waiting for the founder's OK
  research: ["research-test"], // the tool "research" (/mcp/latest), ScrapeCreators mocked: the catalogue, who has it, arguments, the price said first, the wallet (taken before, given back), the day, the answer as outside text
  "computer-tool": ["computer-tool-test"], // the tool "computer" (/mcp/latest): a company's own computer, its files in and out, minutes from the wallet, the limit a month
  computer: ["computer-test"], // the cloud computer (env.COMPUTER of one app): who may use it, jobs, files, time, crashes, the way out; its container is this machine's shell
  "open-access": ["open-access-test"], // Open Access ("open" in openpolsia.json; app-open-*.ts): the config, tiers per UTC day, the 402, keys (hashes only), paid calls and X-Price, the ledger (a row per paid call, 90 days, the statement), Stripe's events once, login by payment, names and the EU, hashed IPs, agents' top-ups (the switch, a direct charge with a cloned card, the month's most, SCA, no retry), apps without it; Stripe faked
  "stripe-owner": ["stripe-owner-test"], // the founder's own Stripe account for all companies only they are in (stripe-owner.ts): which companies, the tag on every create, held invites, events by tag; every migration, the real tools, keys, proxy, confirm link and webhook, Stripe faked
  "verified-revenue": ["verified-revenue-test"], // "Show revenue publicly" (revenue-public.ts, payments/revenue.ts, pages/revenue-page.ts): the owner's switch only, off by default, off for good after a handover; refunds, lost disputes, the currency, MRR with coupons by id; months closed 10 days after they end and frozen, MRR once a month, rounded to 2 figures, counts in bands, the current month, a settling one ("fewer than 5" for 0 to 4), under 5 customers and one over 20% or two over 35% as ranges, refunds and lost disputes past 10% after freezing revised (won ones never), no app split in open months, MRR taken again in its month a range, months closed before turning on again as ranges, MRR only for subscriptions that paid (not refunded) and were active 14 days before (the second and third reviews' attacks); paused subscriptions; the other brand's page a 301, a slug or brand change not shown until made for it; off resets the object and bumps its generation; on again within the hour reads nothing; payment links with custom price ids and schedules from a subscription untagged, an idempotency_error from the tag sent once more untagged, a retried link whose price can't be read a 503; bare metadata= stripped only on what carries the tag and its actions; a failed run after a clear writes nothing; attach_payment refused; customers by customer, email or card; per app (the proxy's firmkit_app, bare metadata= stripped) and other; off hides everything; a view never computes; one at a time, an hour after a failure; the in-toto revenue/v1 statement signed with App Provenance's key (DSSE), checked against the JWKS by its verifyEnvelope and by revenue-provenance-verify.js next to the spec's verify.js, end to end from Link rel="revenue"; no customer data
  "payments-reminder": ["stripe-onboarding-reminder-test", "stripe-confirm-reminder-test"], // the reminder to finish live Stripe onboarding (stripe-onboarding-reminder.ts), Stripe and Resend faked; and the confirm reminder (below)
  "confirm-reminder": ["stripe-confirm-reminder-test"], // one email when a live Stripe write still waits for the founder's OK a day on (stripe-confirm-reminder.ts): which cards, when, to whom, the text, claims; the companies' objects and Resend faked
  bash: ["bash-test", "bash-workerd-test"], // the bash tool: what a command does to documents and stored files (text, images, R2), one undo, conflicts, odd titles, limits, the same as real bash; in workerd: the isolate, time and CPU limits, the transaction
  trash: ["trash-test", "delete-retry-test"], // delete-retry-test: failed deletes of a deleted company's app databases and repos kept and retried until done (delete-retry.ts)
  "delete-retry": ["delete-retry-test"], // also in trash
  "tool-search": ["tool-search-test", "tool-surface-test", "editions-test"], // the MCP tools' descriptions: how they open, their length, and whether a search finds the right tool for what founders ask (research/tool-findability.md)
  "site-chrome": ["site-chrome-check.mjs"], // the site's one header and footer (site-chrome.ts): no page's code writes its own, every static page has the markers, every public page as served one header and one footer with the same sections and links in the same order (a script of its own: run as it is)
  "mcp-freeze": ["mcp-freeze-test"], // the freeze (src/mcp/unreleased.ts): /mcp and /claude/mcp serve the tools and instructions of scripts/fixtures/mcp-frozen.json byte for byte, per client; /mcp/latest is /mcp plus exactly the unreleased parts; a call with one is refused at the frozen addresses (OP_FREEZE_UPDATE=1 writes the snapshot, for a release)
  usage: ["usage-test"],
  wallet: ["wallet-test", "pricing-v3-test", "monthly-topup-test", "finances-test"], // the usage wallet: holds, the ledger, Stripe's webhook (mocked), the tools and confirm links; the monthly top-up, the card bonus, credit lots and expiry; finances-test: /billing's money across companies (the company picker, Cost per day = what the monthly limit counts, Sales per day in USD, Recurring folded with its warnings, card payments, the CSV)
  ads: ["ads-test"], // first-party ads: drafts, the card, the wallet reservation and release, Google, Meta, Snapchat, Microsoft and TikTok faked, the tick, caps, kill switch, currency, Snap's and TikTok's sign-in, TikTok's transfers
  whatsapp: ["whatsapp-test"], // WhatsApp per company (whatsapp.ts): the sign-up page and Meta's answer (state, owner), the sender registered (Senders API), Meta's code never read, the webhook into the inbox, the 24-hour window, templates, caps, the bill (Twilio faked); also in phone
  phone: ["phone-test", "phone-ireland-test", "phone-recordings-test", "phone-browser-test", "whatsapp-test", "texting-test", "phone-ai-test"], // phone on Twilio (phone-ireland-test: EU companies through Twilio's Ireland region: both regions' calls under the limits, a number's move and way back, the apps' requests) (phone-ai-test: an AI answers or calls, phone-ai.ts and the recipe's ai.js) (texting-test: registering to text US numbers, texting.ts): subaccounts, the restricted key, numbers and the wallet, metering, stops, the webhook proxy, compliance, the add-phone template (Twilio and Resend faked); phone-browser-test: calls in the browser: who gets a token, its limits, calls both ways, the page's script with a fake Voice SDK
  support: ["support-test"], // the add-support skill's app template (contact form and the assistant), deployed and run
  "edit-video": ["edit-video-test"], // the edit-video skill: its template taken apart with its own script, brand colours readable for any brand, the edit plan; with OP_RENDER= also four sample films
  "mobile-app": ["mobile-app-test"], // the mobile-app skill: the installable web app's files served with the right types (static site, worker site, worker app), its service worker and install button run in fakes; store-check with Apple and Google faked
  "brand-kit": ["brand-kit-test"], // the start-my-business skill's brand kit recipe, deployed and run (the brand page, contrast, the PNGs by env.BROWSER kept in env.FILES)
  books: ["books-test"], // the bookkeeping skill's app template, deployed and run (Stripe's balance transactions, expenses, the VAT overview, the CSV and its monthly email)
  shop: ["shop-test"], // the launch skill's shop recipe (physical goods), deployed and run (checkout, stock holds, the webhook, emails, the orders page)
  customers: ["customers-test"], // the grow skill's customer list recipe, deployed and run (sign-in, Stripe's payments by cron, imports, the Monday email)
  pipeline: ["pipeline-test"], // the grow skill's sales pipeline recipe, deployed and run (team sign-in, the board and list, events filed by runAppScript, config changes, Forget, the weekday email)
  waitlist: ["waitlist-test"], // the grow skill's waitlist with referrals recipe, deployed and run (its invites cron too)
  survey: ["survey-test"], // the grow skill's forms and surveys recipe, deployed and run
  "short-links": ["short-links-test"], // the grow skill's short links + QR recipe (the go app and its QR encoder), deployed and run
  "connect-welcome": ["connect-welcome-test"], // the welcome email after a first connection with no call (connect-welcome.ts; with a saved plan: the plan's first message, in their language), the one reminder after an interview with no connection and addLinkFor (connect-reminder.ts)
  "get-paid": ["get-paid-test"], // the dashboard's Get paid: the company, the country said before Stripe's form, back into it, then something to buy (get-paid.ts, stripe-countries.ts)
  "setup-plan": ["setup-plan-test"], // the setup plan (setup-plan.ts): the menu, what marks each item done from our data, the default per business type, the plan's line, the facts from D1 and the company's object, /admin/setup
  "setup-measure": ["setup-measure-test"], // measuring the setup plan (setup-measure.ts, migration 0209): savePlan's record (in, left, back), the daily job (the default's items, done_at once, open seen, evals and trials out, before the migration), the 14 days before and after done_at from company_traffic_day and stripe_charge, /admin/setup's Measured, the export and the delete
  "setup-plan-mcp": ["setup-plan-mcp-test"], // the setup plan over MCP (setup-plan.ts, step 3): at /mcp/latest updateCompany setup, setupPlan in whoami and companyOverview, the instructions, nextStep from the plan (step 6), dailyIdeas setupNext, /admin/stuck plan next; at /mcp none of it; the real worker, every migration
  "setup-card": ["setup-card-test"], // the dashboard's Setup card (pages/setup-card.ts, step 5): the open and begun items, the done line, Not for us and its undo (POST /api/setup/hide: the owner, same origin), one Set up button with the menu's words only; on the company page in the Next line's place (a guard step kept above it) and on /connect with its rows' controls; the real worker, every migration
  "founder-step": ["founder-step-test"], // where a founder stands: milestones, the one step, /admin/stuck, the dashboard line (founder-step.ts)
  "reminder-stop": ["reminder-stop-test"], // the founder's stop link for our reminders (reminder-stop.ts): GET asks, POST stops, bad links refused, both brands
  "signup-mail": ["signup-mail-test"], // no sign-up emails to founders (signup-mail.ts, 24 Dec): a live sign-up is saved and sends nothing; the links in the emails sent before (stop: they have ended; next: their AI); updateCompany signupMail a no-op
  "owner-mail": ["owner-mail-test"], // a company's email sent on to its owner's own mailbox (owner-mail.ts): what is sent and how it looks, every case not sent on, the limits, off by link, page, AI and bounce, the follow link
  ideas: ["ideas-test"], // daily ideas: dailyIdeas, sendIdeas and startIdea, the email, its links, the answers to ideas@, stop, handover, deletion, export
  account: ["account-test"], // the account: the export (exportAccount, the dashboard, the download link), the deletion (its emailed link, blockers, the click, the wallet refund, the cron); the real worker, D1 on SQLite
  "sign-in": ["sign-in-test", "connect-back-test"], // connect-back-test: a connect from an AI app that comes back after the sign-in, and what must not (connect-back.ts); sign-in (sign-in.ts, auth.ts): the page (Google, Microsoft, an emailed link), founder pages to it and back (the next allow-list), Microsoft (state, PKCE, nonce, verified email, linking), the emailed link (hashed, 15 minutes, once, any browser, the old session ended), the rate limits, same-origin only, admin Google-only; the real worker, D1 on SQLite
  "company-context": ["company-context-test"], // the company's context and log (company-context.ts, company-log.ts, migration 0134): updateCompany oneLiner, stage, kpis and their caps, companyLog add, resolve, list, momentum per mode and ISO week, the central fields after a log write, companyOverview, listCompanies' nested tree, the dashboard, /admin/context, dailyIdeas, the export, a deleted company; the real worker, every migration
  "company-tree": ["company-tree-test"], // a company under another, per person (company-tree.ts): set, clear, move, the depth limit, loops, others' companies, per person, lost access, a handover; updateCompany and createCompany parent, listCompanies under; the company page's Under form (same origin); /dashboard's tree; the real worker, D1 on SQLite
  payer: ["payer-test"], // someone in the team pays for a company (payer.ts): the right, accepting, the switch in a month, the owner's 7 days, failures, leaks; the real worker and CompanyDO
  "founder-intro": ["founder-intro-test"], // who the founder is (founder-intro.ts): founderIntro, saveFounderIntro, /account, the question; the real worker, D1 on SQLite
  "approvals-instant": ["approvals-instant-test"], // /approvals without waiting (approvals.ts answerJson, approvals-client.ts): what the list's script is told, a browser that leaves, the page's reads; then the script in headless Chrome: the next card at once, double clicks, failures, no network, signed out, the passkey, no script
  "confirm-in-chat": ["confirm-in-chat-test"], // "Confirm in the chat" (confirm-switch.ts, confirm-in-chat.ts): the switch, each action on and off, whose a code is, used, expired, changed, the database failing, ChatGPT, a secret's value in no log; the real worker, every migration
  subprocessors: ["subprocessors-test", "ai-confirm-test", "dpa-test"], // the sub-processor list (subprocessors.ts) and the switch "Only use providers with a data processing agreement" (customer-data.ts): /security from the list, requireDpa at every processor, the switch on the page and in updateCompany, the AI attestation (asked at the sign-in, and after it: ai-confirm.ts; 180 days); the real worker, D1 on SQLite
  dpa: ["dpa-test"], // the DPA accepted per company (company-dpa.ts): the card, the row and the activity, the copy for the team, updateCompany's dpa, the version from /dpa; also in subprocessors
  members: ["members-test"], // members, roles, invitations and ownership transfer (members.ts, mcp-members.ts); a handover or an admin waits for the owner's confirm on /approvals with a passkey (confirmations.ts, approvals.ts, stepup.ts: WebAuthn with a software authenticator, the first passkey's 24 hours, a key made up on our other site, one passkey for both sites with Related Origin Requests and the ones from before, a stale page); the real worker, D1 on SQLite
  "claude-auto-connect": ["claude-auto-connect-test"], // Claude's auto-connect for a company's team (auto-connect.ts, claude-org.ts): a fake Claude issuer and its keys, every check of an assertion refused once, turning it on (the owner's passkey), what a token reaches, removed people, off in the middle of a token
  trial: ["agent-trial-test"], // the agent-first trial: POST /trial, its limits and tools, the claim link, expiry, the preview guard
  "removed-pages": ["removed-pages-test"], // the audience pages taken down on 24 Dec 2026 (guides.ts REMOVED_FOR_PAGES): no page, a 301 each with the query string, linked from no file in src/, public/, skills/ or blog/; /for/teams, /for/ai-agencies and /cofounder stay
  blog: ["blog-test"], // the blog (pages/blog.ts, blog/*.md): /blog, the posts and their diagrams, the Atom feed, the sitemap, the footers, the renderer, links to the repo
  trust: ["trust-test"], // security.txt, /security, /dpa, /status (live checks, incidents, 503), the footers' trust links; the real worker
  pricing: ["pricing-v3-test"], // pricing v3: the billing part's flag (PRICING_V3_BILLING_FROM) inert unset, the card gate, the shared allowance, auto-charge limits only the founder raises, reservations, a failed recharge's grace and overdraft, the monthly limit, the builder share, domains + 10%, the paywall, the subscribers' route
  "email-layout": ["email-layout-test"], // the one look of our own emails (email-layout.ts): each with an HTML part rendered in both brands, every email with our look but the letters from Jan listed there, no other HTML or door for platform mail
  "email-previews": ["email-previews"], // not a check: a page with every email the other sets' tests sent (OP_EMAIL_CAPTURE, OP_EMAIL_PREVIEWS)
  notices: ["notices-test"] //the notice mailer and terms versions: the template, recipients, the dry run, batches, retries, the stop on bounces (the real webhook), the dashboard OK
};

const name = process.argv[2];
if (!TESTS[name]) {
  console.error(`usage: node scripts/check.mjs <${Object.keys(TESTS).join("|")}>`);
  process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds its packages (stripe,
// miniflare, esbuild and typescript stay external: Node loads them as they are)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-check-"));
// The tests' own temp folder (os.tmpdir() in each), removed with all they leave in it. Not in dir: the system's is
// short (a Unix socket's path has at most ~104 characters) and outside the repo, so no package.json or node_modules is found from it
const temp = mkdtempSync(join(tmpdir(), "op-t-"));
let failed = false, child, stopped;
/** Ctrl-C or a kill: on to the test (killed if it is still there after 5 s), then the folders go. Only a SIGKILL of this process leaves them */
const stop = (signal) => {
  stopped = signal;
  child?.kill(signal);
  setTimeout(() => child?.kill("SIGKILL"), 5000).unref();
};
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
for (const s of SIGNALS) process.on(s, stop);
/** Runs Node on a test, in its own process (not spawnSync: a signal would wait until the test ended) */
const run = (args, o) =>
  new Promise((done) => {
    child = spawn(process.execPath, args, { stdio: "inherit", ...o, env: { ...process.env, ...o.env, TMPDIR: temp, TMP: temp, TEMP: temp } });
    child.once("error", (error) => done({ status: null, error }));
    child.once("exit", (status, signal) => done({ status, signal }));
  });
/** A test file's process ended: named when it failed (one that crashed printed nothing itself) */
const ended = (test, r) => {
  if (r.status === 0) return;
  failed = true;
  console.log(`FAIL ${test}: ${r.signal ? `stopped by ${r.signal}` : r.error ? r.error.message : `exit ${r.status}`}`);
};
const addresses = join(dir, "addresses.txt");
const capture = process.env.OP_EMAIL_CAPTURE;
try {
  for (const test of TESTS[name]) {
    if (stopped) break;
    // A package of its own (packages/<name>): its tests as they are (node --test)
    if (test.startsWith("packages/")) {
      const r = await run(["--test"], { cwd: join(root, test) });
      ended(test, r);
      continue;
    }
    // A check script of its own (scripts/<name>.mjs): run as it is
    if (test.endsWith(".mjs")) {
      const r = await run([join(root, "scripts", test)], { cwd: root });
      ended(test, r);
      continue;
    }
    const out = join(dir, test + ".mjs");
    await build({
      entryPoints: [join(root, `scripts/${test}.ts`)],
      bundle: true,
      format: "esm",
      platform: "node",
      outfile: out,
      logLevel: "error",
      // Minified as it is deployed (wrangler.json), names kept as wrangler does
      minify: true,
      keepNames: true,
      external: ["stripe", "miniflare", "esbuild", "typescript"],
      // The worker imports the public pages and the skills as text
      // (src/html.d.ts, src/md.d.ts), the PNG logo as bytes (src/png.d.ts)
      loader: { ".html": "text", ".md": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" },
      // This Node (the PNG bytes: no Uint8Array.fromBase64 in every Node)
      target: `node${process.versions.node.split(".")[0]}`,
      // Some bundled CommonJS packages (the AI SDK's) require Node built-ins
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
      // The Workers runtime is needed only for its classes: a stub is enough here
      plugins: [
        // Each email of ours a test sends: its links are words (email-addresses.ts), else the set fails below.
        // OP_EMAIL_CAPTURE=<folder> also keeps it, as the code gave it to the sender, for scripts/email-previews.ts
        {
          name: "email-watch",
          setup(b) {
            b.onLoad({ filter: /\/src\/capabilities\/email\/platform-email\.ts$/ }, (a) => {
              const code = readFileSync(a.path, "utf8"), seen = "    const payload = (address: string";
              if (code.split(seen).length !== 2) throw new Error("platform-email.ts changed: email-watch (check.mjs) no longer sees each email");
              return {
                loader: "ts",
                contents:
                  `import { appendFileSync as __add, writeFileSync as __keep } from "node:fs";\nimport { addressProblem as __problem } from ${JSON.stringify(join(root, "scripts/email-addresses.ts"))};\n` +
                  code.replace(
                    seen,
                    // (an alert to the admins, owner-alert.ts ALERT_FROM, quotes what it is about to the letter: addresses too)
                    `    { const __p = mail.from === "monitor@openpolsia.com" ? null : html ? __problem(b(mail.subject), html) : "\\"" + mail.subject + "\\" has no HTML: making it failed (see the log)"; if (__p) __add(${JSON.stringify(addresses)}, __p + "\\n"); }\n` +
                      (capture ? `    __keep(${JSON.stringify(capture)} + "/" + crypto.randomUUID() + ".json", JSON.stringify({ test: ${JSON.stringify(test)}, key: idempotencyKey, mail }));\n` : "") +
                      seen
                  )
              };
            });
          }
        },
        {
          name: "cloudflare-workers-stub",
          setup(b) {
            // "The real worker" in a test is the whole Worker as it is deployed:
            // src/entry.ts in front, src/worker.ts behind it
            b.onResolve({ filter: /\/src\/worker$/ }, (a) => (a.importer.startsWith(join(root, "scripts")) ? { path: join(root, "src/entry.ts") } : undefined));
            b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" }));
            b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents: "export class WorkerEntrypoint {}\nexport class RpcTarget {}\nexport class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\nexport const env = (globalThis.__workersEnv ??= {});\n",
              loader: "js"
            }));
          }
        }
      ]
    });
    // Each test in its own process (some end with process.exit); tests read
    // migrations/ and src/ from the repo root
    if (stopped) break;
    const r = await run([out], { cwd: root, env: { OP_ROOT: root } });
    ended(test, r);
    if (existsSync(addresses)) {
      for (const l of new Set(readFileSync(addresses, "utf8").trim().split("\n"))) console.log("FAIL an email's links: " + l);
      rmSync(addresses);
      failed = true;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
  // (again for a second or so: a process a test left behind may still write there)
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    console.error(`The tests' temp folder is still there (${temp}): ${e.message}`);
  }
}
// Stopped: end by that signal, as without the handlers
if (stopped) {
  for (const s of SIGNALS) process.off(s, stop);
  process.kill(process.pid, stopped);
  await new Promise((r) => setTimeout(r, 1000));
}
process.exit(failed ? 1 : 0);
