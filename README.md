[![Chat with Repo](https://badge.forgithub.com/janwilmake/openpolsia?badge=chat)](https://uithub.com/janwilmake/openpolsia)

## Guiding principles

Check every feature against these. When two of them conflict, say so and choose on purpose.

1. **Starting a company takes almost no effort.** Describe an idea (or not even that), and within minutes there's a company with a name, a plan and a live website.
2. **No AI knowledge or online-business experience needed.** No prompts to write, no tools to choose, no jargon. The agent knows what a business needs next and explains it simply.
3. **Runs on the side, about 15 minutes a day.** Agents do the work. The founder stays in control and can step in at any moment, or just watch.
4. **One Google sign-up is enough to get your first revenue.** Don't make founders connect anything they don't need to. OpenPolsia provides the email address, the website and the hosting, and should eventually provide payments too. Every extra account to create or connect costs founders.
5. **Re-engage founders intelligently.** Bring founders back with a reason: show progress, ask for a decision only they can make, and hand them the small piece of work only they can do (post this text there, approve this offer). Founders never have to wonder whether anything is happening.
6. **Results, not output.** A mission document is output. Visitors, sign-ups and revenue are results. Measure results, show them to the founder and steer by them.
7. **Cheap to try, sustainable to run.** Free users get a real first impression on a cheap model. Paid companies get the best model. Every AI and API cost is measured against revenue (see `/admin/metrics`).

What we build next, and why: [ROADMAP.md](ROADMAP.md).

Known tension: until OpenPolsia handles payments itself (Stripe Connect), founders create their own payment link (Stripe, Gumroad or Lemon Squeezy) and paste it in the chat. That breaks principle 4 a little, but it keeps the path to first revenue to minutes instead of months.

## Website and apps

The company website is an app like any other: the main app `site`, with its files in the documents `apps/site/` (`apps/site/index.html` is the home page) and served at `https://<slug>.openpolsia.com`. Other apps live in `apps/<name>/` at `https://<name>--<slug>.openpolsia.com`. See `src/apps.ts`.

- **Static or worker.** A folder with `index.html` is a static app. A folder with `index.js` is a worker app (a plain ES module, run through the Worker Loader; trial and paid companies only), and with `export class App` it gets its own SQLite database per environment.
- **Publishing.** `deployApp` makes a preview (secret address `<name>--preview-<token>--<slug>`), `promoteApp` (or `deployApp` with `goLive`) puts it live at once. Nothing needs the founder's approval; the AI is told to ask first for big changes. `rollbackApp` and the dashboard's Roll back put the previous live version back.
- **Sign-ups** are part of the app, not of OpenPolsia: the sign-up recipe (`SIGNUP_WORKER_TEMPLATE` in `src/app-runtime.ts`) is a worker whose forms post to `/signup` and land in the app's own `signups` table. The AI reads app databases with the read-only `queryAppDb` tool.
- **Logs** (`src/app-logs.ts`), like `wrangler tail`, for every worker app (the website too when it is one), preview and production: console lines (each cut to 2 KB), uncaught exceptions with their stack, and one line per request (method, path with query values masked, status, ms), the AI's own `testApp` and curl included. Every worker app runs behind a wrapper module (`src/app-runtime.ts`) that patches `console` inside the app's sandbox and sends the lines back to the company DO with the next response, in an internal header (about 16 KB per response; the rest follows with the next one; lines logged after a response, e.g. in `waitUntil`, go with the next request). An exception becomes the same 500 page and last error as before. The DO strips the headers, checks their size itself (at most 24 KB, before decoding; the wrapper's cap runs in the app's sandbox), attributes the lines to the app and environment it called (an app can't write another's lines), masks secrets (company secret values, also a value cut in half at a line limit, cookies, well-known key formats, token-like path segments), drops late lines of deleted apps, and writes them in batches (every 5 seconds or 200 lines) into a ring buffer per app and environment: the last 1,000 lines or 512 KB, at most 7 days. The AI reads them with `appLogs {app, env, since, level, limit, search}` (wrapped as untrusted app output; `testApp` also returns its request's lines); the app card has a Logs fold with the last 50 lines of the live app or its preview. Checks: `npm run check:app-logs`.
- **Own domains** (`src/domains.ts`, migration 0017): per app one production domain and one preview domain (the latest preview, never indexed), for active companies of subscribers.
- **Analytics** (`src/analytics.ts`), on for every app and environment: every app request is resolved to (company, app, env) in `resolveCompanyHost` (worker) and counted in `onServed` (company DO), after the response, without cookies or third-party scripts. Hits are added up in memory and written every 10 seconds or 100 hits (one upsert per counter and key); an evicted DO loses at most those seconds. Kept as aggregates in the company DO for 90 days: daily totals, and per day the top sources, pages, countries, form submissions (form POSTs answered 2xx/3xx), API calls (other writes), AI crawlers (named, list `AI_AGENTS`) and the pages they read, search engines, other bots (per name only), the 4xx/5xx visitors got per path and app crashes, at most 100 keys per kind and day. Unique visitors use a daily salted hash; no IP, user agent or query string is stored, and id-like path segments (emails, UUIDs, long numbers and tokens) are stored as `:id`. Each app card shows the numbers (`src/pages/analytics-panel.ts`), the AI reads them with `getAnalytics`, and the weekly update reports them. Checks: `npm run check:analytics`.
- **The old website.** Until this change the subdomain served `website/*` documents. `src/site-migration.ts` copies what was served into `apps/site/` and makes it live, once per company: inline on the first request that needs the website, and for everyone with `POST /admin/api/migrate-sites {limit, after}` (in batches; repeat with `after` = the returned `next` until it is null). Afterwards `POST /admin/api/cleanup-sites {limit, after}` (same batches) is a dry run that lists per company the first 20 titles that would go and their count; only the body `{"confirm":"delete", limit, after}` (and no `dry` parameter or field) deletes the old documents for good: `website/*` and the old AI copies titled `... (website/<path>)` that are HTML pages, both only when created at or before the migration, never `apps/*`. A company is only cleaned when its migration finished OK (`migrated` with the app "site" live in `apps/site/` and every live file there, or `no_website`); others are skipped with a reason. Each deleted document's id and title is logged; done companies are recorded (`site_migration.cleaned_at`) and skipped on a re-run. **Undo:** restore the company's Durable Object with point-in-time recovery (30 days) to just before its `cleaned_at`. Checks: `npm run check:site-cleanup`.
- **Admin writes** (`src/admin-guard.ts`): a POST, PUT, PATCH or DELETE under `/admin` needs Origin `https://openpolsia.com` (or the local dev server), or no Origin and an admin bearer token (`scripts/opadmin.sh`), and a JSON body; company sites on `*.openpolsia.com` are the same site, so cookies alone don't stop them.

## Files and APIs in bash

The AI's `justBash` tool is how it works on files with internal and external APIs (instead of one built-in tool per job, such as "edit image"). See `src/bash-sandbox.ts`, `src/net-guard.ts`, `src/bash-routes.ts`.

- **Files.** `/docs` holds the documents at their titles (`/docs/apps/site/index.html`), images as real image files. After each command, new and changed files under `/docs` are saved as documents: text as text, `.png/.jpg/.jpeg/.webp` as base64 (as `generateImage` stores them, so apps serve them). Other binary files aren't saved; deleting or moving a file doesn't delete its document (reported, and the file comes back); files outside `/docs` are thrown away. A document changed elsewhere while a command ran isn't overwritten: SQLite triggers count a revision per document (`document_rev`), which is also how bash notices changes made by other tools and runs. A document holds at most 1.9 MB stored; app folders keep their file and size limits.
- **curl** goes through a guard: https only, default port, public host names whose DNS answers (DNS-over-HTTPS) are all public addresses (no IP literals, localhost, `*.internal`, metadata hosts, private/link-local/CGNAT ranges, workers.dev), redirects followed by the guard (at most 5, each hop checked again), 15 s, 10 MB up, 15 MB down, 25 requests per command and per company per day 50 (free) / 500 (paid). The company's own apps (previews with their token, own domains) are answered in-process and not counted as visits; other companies' apps as for any visitor; other openpolsia.com addresses are blocked. Every request is logged in the company DO (`bash_net_log`, last 500: method, host, path without query, status, bytes), shown to admins as `netLog` in `/admin/api/company/:id`. Once curl got any answer in a run (a status, headers or a body), stdout and stderr of every later bash command in that run are wrapped in UNTRUSTED INPUT markers. Documents bash saves from curl answers (or in a run that downloaded) are recorded in `document_source` (cleared by a trigger when anything else writes the document); `readFile` wraps their content, and a bash command that reads one makes the run's output wrapped. Requests to apps carry no client-address headers of their own: `cf-connecting-ip` is a fixed documentation address per company. The customer-email routine has no bash.
- **Secrets** (`src/secrets.ts`; dashboard, Secrets card): a name and a value, nothing else (the old `hosts` column is kept but unused). AES-GCM in the company DO, key derived with HKDF from `BETTER_AUTH_SECRET`, bound to company and name. Nobody reads a value back: the browser sees "set on <date>", the AI only names (`listSecrets`).
  - **Bash.** `$NAME` is a placeholder; the guard puts the real value in (URL, headers, Basic auth, body) for a request to any public host it allows anyway, never to an internal target (own apps, images API). A redirect to another host drops credential headers and every header that carries a secret (as curl does), and isn't followed when the URL or a re-sent body still carries one (the 3xx comes back unfollowed). Values that come back are masked as `[secret NAME]` in answers, stdout/stderr and so in saved documents (raw, %-encoded in any case, form, HTML entities, JSON escapes, base64/base64url); text is masked before it is cut. The values are loaded on the first request of a run that has secrets, so an own app echoing one is masked too. A replaced or deleted value stays masked for 30 days, as `[secret NAME (old)]` (kept encrypted in `company_secret_retired`, at most 5 per name). A secret added during a run is a bash variable from the next command. Every host a secret was sent to is remembered (`company_secret_use`, newest 5 per secret, host and time only) and shown on the Secrets card ("Used with api.resend.com, 2 h ago").
  - **Worker apps.** `apps/<app>/openpolsia.json` `{"secrets": ["RESEND_KEY"]}` names the secrets an app gets as plain strings in its env (`env.RESEND_KEY`, `this.env` in `class App`), in preview and production. `deployApp` refuses bad JSON, unknown keys and names that don't exist (and secrets for static apps). Values are decrypted when the sandbox starts, never stored with a version; the Worker Loader id includes a hash of those secrets' `updated_at`, so a replaced or deleted secret applies on the next request without a deploy (a running database facet is restarted). Masked (current and 30-day-old values, taken after the app answered) in what OpenPolsia keeps or shows from an app: the last error, the `app_failed` metric, `testApp` (read past its 2 KB cut, masked, then cut) and `queryAppDb` results (numbers too, and a key the app cut at 2000 characters up to the cut). `openpolsia.json` is never served. The Secrets card lists the apps that get each key.
  - **"Add key" card.** The AI's `requestSecret {name, why, replace?}` makes a founder-only card (`secret_request`, at most 3 open, within the card limit) with the name, the AI's reason and a password field; Save posts straight to the Secrets endpoint (same auth and CSRF rules), never to the card, chat or logs, and saving the key closes the card and wakes the AI: a task that asked runs again (todo, due now; not while it runs), a chat gets a one-line note for its next turn. The AI is told never to ask for a key in chat.
- **Images API**: `POST https://openpolsia.com/api/images/transform?width=800&format=webp` with the image as the body (or a multipart file), on the Cloudflare Images binding (`IMAGES`). Options: width, height, fit, gravity, rotate, flip, format, quality, blur, background, trim, segment=foreground. For the AI's curl and for apps (AppGateway), attributed to their company; 401 from the internet. Max 20 MB in, per company per day 20 (free) / 300 (paid), each recorded as usage (`image_transform`, $0.0005).
- Checks: `npm run check:bash` (guard, secrets and the text/binary round trip, in Node). In workerd with the local Images binding: `npx wrangler dev -c scripts/bash-dev.wrangler.json --port 8799` and open it (the local Images simulator ignores segment, blur and trim).

## Files (R2)

Large and binary files (PDF, zip, docx, xlsx, audio, video) live in R2, next to the documents (text in the company DO). See `src/files.ts` and `src/app-files.ts`.

- **Setup.** R2 bucket `openpolsia-files` (binding `FILES`; `openpolsia-files-dev` for `wrangler dev`) and D1 migration `0022_files.sql` (`file_object`, `file_cleanup`, `file_reconcile`; also created on first use).
- **Keys.** `<companyId>/files/<path>` are company files: made for or uploaded by the founder, listed on the dashboard (Documents tab, Files). `<companyId>/apps/<app>/<env>/<path>` are an app's files, preview and production apart like the app databases. Paths: letters and digits of any language, spaces and `. _ - ( ) + , = @ ~`; no leading `/`, no empty, `.` or `..` parts, at most 400 characters, 12 levels and 850 bytes as a key in UTF-8; stored in NFC. Company files can't be under `apps/`.
- **Apps.** A worker app gets `env.FILES` (`this.env.FILES` in `class App`): an RPC stub of `AppFiles` from `ctx.exports`, with props `{companyId, app, env, tier}` set by the company DO, so it only reaches its own folder (a secret can't be named `FILES`). `get(path)` gives `{body, size, contentType, uploaded}` or null (`{range}` optional), `put(path, textOrBytes, {contentType})` or `put(path, stream, {size})`, `head`, `list({prefix, cursor, limit})`, `delete`. Nothing is public: an app serves a file itself (`new Response(f.body, ...)`).
- **The AI (bash).** `https://openpolsia.com/api/files/<path>` and `.../api/files/apps/<app>/<env>/<path>`, answered in-process for the run's company (401 from the internet): GET downloads, a folder URL ending in `/` lists as JSON (`?all=1` for everything below), PUT uploads (the body or a multipart file), PUT with `X-Copy-From: <path>` copies on the server (an app's output into company files, also past bash's 10 MB / 15 MB curl limits), DELETE. Answers count as downloaded data (bash output wrapped as untrusted). Apps can't write company files: the AI downloads an app's output and uploads it, or copies it.
- **The founder.** `/api/company/:id/files/...` (signed in, owner, writes same-origin only): download as an attachment (`nosniff`, `CSP: sandbox`, `Cross-Origin-Resource-Policy: same-origin`, since other `*.openpolsia.com` sites are same-site), upload into `uploads/` (streamed, Content-Length required; an existing name becomes `name (2).ext`, never replaced), delete. The dashboard's list (first 100 company files, 20 per live app) is cached in the company DO for 30 seconds; uploads, deletes and the AI's writes clear it.
- **Limits.** 100 MB per file; 1 GB per company with the trial or subscription, 100 MB without (all its files and its apps' files); per company per day 50,000 reads and 5,000 writes (free: 1,000 and 200) in `daily_cap`.
- **Usage.** One D1 row per file (`file_object`); a company's usage is the sum of its rows. A put writes its row before the R2 put, with the quota check in the same INSERT (a smaller replacement always fits), and puts the old row back if R2 fails; a delete removes the row, so parallel deletes or replacements can't count twice. The 15-minute cron checks a few companies' rows against an R2 listing (rows younger than 10 minutes are left alone: a put may be running) and corrects them.
- **Cleanup.** Deleting an app deletes its folder (both envs); deleting a company everything under its prefix. A company's prefix is queued in `file_cleanup` only after its company row is deleted, and the cleanup never deletes a company prefix while that row exists. Prefixes are deleted in batches of 1000 (list, delete, repeat: safe to resume); the 15-minute cron finishes interrupted ones, and one that failed waits longer each time (15 minutes, doubling, at most a day). A new app can't take the name of an app whose folder is still being deleted.
- Checks: `npm run check:files` (in-memory R2, SQLite as D1).

## Git repos (Cloudflare Artifacts)

A company can keep a folder of its files (for example `apps/booking`) in a Git repo: the AI commits after meaningful changes, and a restore ("undo") is a card the founder approves. The company's documents stay the source of truth. See `src/repos.ts` and `src/git-pack.ts`.

Repos live on the company's repos host, `https://<slug>-repos.openpolsia.com` (`src/repos-host.ts`, pages in `src/pages/repos-host.ts`): `/` lists them; `/<repo>` is laid out like a familiar code-hosting repo page (white, light only): the top folder's files and folders with the last commit, its README, an About sidebar, and a Code menu with how to clone. `/<repo>/tree/<path>` is a folder, `/<repo>/blob/<path>` a file (text with line numbers, images inline, Markdown rendered or `?plain=1`), `/<repo>/raw/<path>` the file itself, `/<repo>/commits` the last 100 commits. The dashboard's Documents list links there, through `/repos-login`, so the founder arrives signed in. Repos are private by default: visitors see only public ones, and a private repo answers 404 like one that doesn't exist, on every page above. The signed-in founder sees all of them, the Public switch (only the founder can flip it; the AI has no tool for it; an inline box warns that the whole history becomes public, and the repo of all documents needs its name typed; the server checks too), Clone (a read-only link, 7 days), "Share a read-only link" for a customer (30 days) and "Revoke all links". A link for a customer that the AI proposes is a card: the token is made only when the founder approves, and only the founder sees the link; the AI never gets a token.

- Owner sign-in: the dashboard session cookie stays on openpolsia.com. `/_/login` goes to `openpolsia.com/repos-login`, which checks the session and ownership and hands back a signed, single-use token valid 60 seconds; `/_/auth` turns it into an HttpOnly cookie for the repos host only, checked against the dashboard session on every request (ends with it, at most 7 days). Owner actions must come from the repos host itself (`Sec-Fetch-Site` / `Origin`).
- Public repos: `git clone https://<slug>-repos.openpolsia.com/<repo>` (also `/<repo>.git`), no token. A read-only smart-HTTP proxy to Artifacts allows only `GET info/refs?service=git-upload-pack` and `POST git-upload-pack`, with a read token the DO stores encrypted (reused across restarts, revoked when the repo goes private, not touched by "Revoke all links"); request bodies up to 4 MiB, responses up to 256 MiB, 180 s. Daily limits: 300 Git requests per visitor IP (IPv6 by /64, hashed), then 3,000 per company, then a platform-wide cap on pack requests (POSTs) only. The repo page's recent commits are read once per head commit.
- Files: folder listings come from the file list the DO stores with each commit (no Artifacts call); file contents are read from Artifacts by blob and cached in memory (8 MB). Text is shown up to 512 KB and 5,000 lines; Markdown is rendered up to 100 KB (longer files show as code; tables at most 64 columns and 1,000 rows; at most 2 MB of HTML; rendered READMEs are cached by blob). Raw files go up to 2 MB, streamed; visitors get 2,000 raw requests per IP (hashed) and 20,000 per company per day, the owner has no limit.
- Safety on this host (it carries the owner cookie): README and `.md` files are rendered on the server (`src/pages/repo-markdown.ts`): no raw HTML, links only http(s) or paths inside the repo, images only from its raw endpoint. `/raw/` serves raster images as images and every other text file (HTML, SVG and JavaScript included) as `text/plain`, binaries as downloads, always (errors too) with `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'` and `Cross-Origin-Resource-Policy: same-origin`. Paths with `..`, `.`, `.git` or an encoded `/` are refused.
- Checks: `npm run check:repos`.

- One Artifacts namespace, `openpolsia-companies` (the `ARTIFACTS` binding); repo names are `<companyId>--<name>`.
- Commits are pushed over Git smart HTTP by a small pack writer (`src/git-pack.ts`), because the binding and REST API can read repos but not write files.
- Limits: 2 repos per free company, 25 per paid company; at most 16 MB and 5,000 files per commit (Artifacts allows 64 MiB per push and 1 GB per repo); clone links last at most 30 days (owner-made ones: 7 days, 30 for a customer); per company per day 50 commits and 20 clone links, plus platform-wide daily caps (`src/caps.ts`).
- `wrangler dev` uses the local Artifacts simulator (`"remote": false`, needs Git 2.32+), never the deployed repos.

## Own domains

A founder can put an app (the website is the app "site") on their own domain, and optionally a preview address. Cloudflare for SaaS serves the hostname (`src/domains.ts`); the rest is about making it easy (`src/domain-setup.ts`):

- The address is www by default (typing `example.com` gives `www.example.com`), and the bare domain comes with it, not as an extra step: where the provider can point it to us (Cloudflare, an ALIAS record) its record is in the same table and connecting adds it (it redirects to www; its Cloudflare hostname is made only once DNS shows its record, and it's dropped if it isn't live within 7 days). The `@` row and "delete what's at @" only show while the bare domain is ours to point (not after "Stop using it" or when it's connected elsewhere); elsewhere the registrar's forwarding is one of the steps, or one line says the provider can't do it. A subdomain (`shop.example.com`) has no bare domain.
- The dashboard's app card shows one line per domain (hostname, a Live / Setting up / Needs action pill, "Configure"); the whole setup is on the domain page `/dashboard/:id/domain?app=<name>` (owner only), which keeps checking while it's open.
- The provider is detected from the nameservers, and the steps (at most four) use that provider's own field names (`src/domain-guide.ts`). Live DNS (`src/domain-dns.ts`) gives one short line per problem on the domain page and the share page, and the longer "we see / we need" in the emails and the AI's `checkDomain` tool.
- Domains at Cloudflare get "Connect with Cloudflare" (OAuth, `src/domain-cloudflare.ts`): we add the records for www and the bare domain, and ask first when something is already there. A read-only record (a Worker's custom domain) is never touched: the founder is told to remove it from the Worker first. When Cloudflare refuses, the page shows Cloudflare's own words and "Try again", which reuses the token for 10 minutes (no new sign-in). It counts as proof of ownership only when the zone is active and its nameservers are the ones the internet uses for the domain (anyone can add any domain to their own account as a pending zone); otherwise nothing is created. The token is never stored in plain text, and revoked when done (or when its 10 minutes are up). Settings: `CF_OAUTH_CLIENT_ID` (var), `CF_OAUTH_CLIENT_SECRET` (secret), `CF_OAUTH_PUBLIC` ("true" once the OAuth client is public; until then only `ADMIN_EMAILS` see the button).
- Every 15 minutes a cron checks domains that aren't live: an email when it goes live, one when it's stuck for 48 hours, a warning after 7 days, and release only 7 days after the warning (with an email).
- `/domain-steps/<token>`: read-only steps to send to whoever manages the domain (no login, nothing about the company).
- Try the diagnosis on real domains: `npx esbuild scripts/domain-check.ts --bundle --platform=node --outfile=/tmp/dc.js && node /tmp/dc.js www.example.com`. The flows (stubbed Cloudflare and Resend, SQLite as D1, real DNS): `npm run check:domains` (`scripts/domain-flow-test.ts`).

## Notes

What makes Polsia so good:

- really high conversion to wow moment
- the identity of the email sending stays Open Polsia, not your own domain/identity, making it easier for people to be comfortable doing this
- very good branding / logo. it feels like a game

First step - wow moment:

- research the person that logged in
- build and deploy a landing-page for them
- make a tweet about it
- setup an email and send a few
- make a few docuents
- make a few tasks

What are the components needed:

- stripe connect so the ai can make products and pay out the user
- (recurring) tasks that go onto a queue to be executed in parallel
- twitter account to post tweets from
- receive+send email from all addresses of the domain
- documents
- ads
- chat

What is an POC-level that is "good enough"?

- ✅ A user should get one or more durable objects with their own company instance(s): a DB with documents, tasks, chat, email, logs
- ✅ There should be a master D1 db for all users with balance, companies, transactions
- ✅ Google Login -> get name + email. The same wow-factor with good paywall onboarding
- ✅ frontend showing all data available for the company
- ✅ **email integration** to receive emails from `{slug}@openpolsia.com` in the right inbox and also send from any email @openpolsia.com
- ✅ **LLM operator** with systemprompt being a file hierarchy and a user message or task, if given, with tools: writeFile, readFile, justBash (see just-bash library: https://raw.githubusercontent.com/vercel-labs/just-bash/refs/heads/main/README.md), listTasks, createTask, editTask, sendMail, readMail, listMail, sendMessage, webSearch, webFetch (use parallel: https://docs.parallel.ai/api-reference/search-beta/search.md, https://docs.parallel.ai/api-reference/extract-beta/extract.md)
- **subdomain integration**
  - ✅ `*.openpolsia.com` should route to the worker
  - ✅ if a subdomain is the incoming domain, look up the subdomain to get the durable object, then serve `website/*` documents with path if available, otherwise serve 404. for `/` we should serve `website/index.html`. if `website/index.html` is not available, redirect to `openpolsia.com`
- ✅ **task executor queue**
- ✅ improve ui, making it more similar to polsia
- ✅ slug should adapt to the name which should be chosen in the first task
- ✅ make the dashboard auto-update using a SSE endpoint

- ✅ **stripe integration**
  - charge for companies ($50/m/company) and buying tasks ($1/task after 50 free)
  - only the initial creation is done for free, but then, tools are disabled until you purchase at least 1 company. the system prompt instructs the model to say that the user neds to purchase the subscription first.
  - there is a card on the left column 'business' that shows 'Hire Your AI Employee, $1.64/day · Works while you sleep, Start free trial, 3-day trial · $50/mo' that opens the payment modal when clicke
  - the payment modal allows selecing amount of companies to purchase
  - after purchasing there is a way to edit the subscription and also purchase more tasks at $1/task. The tasks are a one-time purchase, while the companies are a subscription.

```
For local testing: stripe listen --forward-to localhost:8787/api/webhooks/stripe
```

TODO

- **explore sandbox** have a coding agent make a real product on github + cloudflare + stripe + any other cli. determine how to login the user in a sandbox.
- cheaper kimi model?
- allow tasks to use MCPs?
- improve prompting of initial tasks so it's more like what we want
- queue 3 tasks without doing them on the free tier
- ✅ fix just-bash to be able to write to documents (see "Files and APIs in bash")
- more visibility on the task queue logic
- **ads** - explore apis for ads
- **browser** explore a browser tool
