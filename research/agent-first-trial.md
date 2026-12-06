# Agent-first trial

Plan of 6 December 2026 (`main` at `da07f32`). Jan: when a founder tells their AI "I want to start a business X", the agent starts at once, with no human sign-in first. The founder keeps the company later, with one click.

## Today

Every `/mcp` request needs an OAuth token, and every token comes from a Google sign-in on `/oauth/authorize` (`src/mcp/mcp-oauth.ts`). An agent with a shell (Claude Code, Codex, Cursor) stops there until a human signs in.

## Ways in, ranked

Reach × friction × effort. Sources are listed at the end. **Not verified** means we could not confirm it from public docs.

| Route | Reach | Friction for the agent | Effort for us | Verdict |
|---|---|---|---|---|
| **A. Trial token**: `POST /trial` without auth returns a bearer token, a claim link and the MCP address | Every client that can send a header: Claude Code, Codex, Cursor, Gemini CLI, VS Code. Also claude.ai and Claude desktop, whose custom connectors take a static bearer header (`static_headers`), and any agent that can `curl` | None: one POST | Small, this PR | **Build now**, behind `AGENT_TRIAL=1` |
| B. Link agent identity (beta) | Agents running `link-cli` v0.27+ | Low, but stock MCP clients don't answer the `Identity-Presentation` challenge | Medium. Verify an SD-JWT with `@stripe/agent-identity`; we must add replay and nonce checks ourselves | Next. Optional header on `POST /trial`: a verified email gets the claim link by email and higher limits |
| C. AgentID (agentid.com) | Agents with an AgentMail inbox | Medium: an OIDC code flow with a browser (headless works). The token lives 10 minutes and has no refresh | Medium: an OIDC client, then we issue our own token | Later. Same use as B |
| D. Stripe Provisioning (we become a provider) | Users of Stripe Projects and the Stripe MCP; hosting is a priority category | None for the agent, but the human needs a signed-in, live Stripe account first | Large, and blocked: private preview, the provider spec is unpublished, intake by email | Jan emails provider-request@stripe.com. The human owns the account from the start, so no claim step is needed |
| (Stripe Directory) | Agents that search Stripe's registry | None | Small | Distribution, not sign-in. Publish a public Stripe profile. Register for the MCP listing preview (`stripe_directory_mcp_server_listing_preview`) |
| (OAuth guest button) | claude.ai, ChatGPT: any OAuth client | A human clicks "Try without an account" instead of Google | Small to medium | Later, if A's static header is too awkward in claude.ai |

**Why A first.** It is the only route that needs nothing from the human, from Stripe or from a beta. It reuses what exists: a trial is a normal grant for a placeholder user, so every owner check, session and limit in `mcp.ts` applies unchanged. B, C and D can later mint the same trial, or skip the claim step.

## A: how it works

1. The agent calls `POST https://firmkit.cc/trial` with `Content-Type: application/json` and an optional body `{"idea": "...", "client": "Claude Code"}`. `?ref=<store>` is counted. Requiring JSON means a browser on another site can't send the request without a preflight, which it won't pass.
2. The answer has: the token (`optr_…`, 7 days), the MCP address, a ready `claude mcp add … --header` line and a Codex snippet, the claim link, `expiresAt` and what stays locked. The agent can also call `/mcp` directly with curl.
3. On our side, the `agent_trial` row is written first. Then come:
   - a placeholder user (`trial-<id>@trial.invalid`, which never receives email);
   - its company (`createCompanyRecord`, free tier, slug `co-<id>`: nothing derived from the idea);
   - a grant (`client_id` `agent-trial`);
   - an access token that ends when the trial ends.

   There is no refresh token and no OAuth client row. If anything fails after the row is written, the trial ends at once and the next expiry run deletes what was made.
4. On every request, `mcp.ts` sees that it is a trial grant. Then:
   - tools/list and tools/call allow only `TRIAL_TOOLS`, plus `claimLink`, with their arguments checked (`trial-rules.ts`: `deployApp` without `goLive`, `updateCompany` without the slug);
   - the company DO checks the same rules again (`caller.trial`);
   - the DO refuses to put an unclaimed trial's app live whoever asks (`deployApp` with `goLive`, `promoteApp`, `rollbackApp`: `apps.ts` `liveLocked`);
   - an unclaimed trial's live hosts (app, website, own domain) answer 404, so there is nothing live even if a promote got through;
   - the instructions say it is a trial, what is locked, and "give the founder the claim link now";
   - whoami carries `trial {expiresAt, claimUrl}`;
   - calls are capped at 1,000 a day.
5. Clients:
   - **Claude Code, Codex, Cursor, Gemini CLI, VS Code**: the agent does it all itself.
   - **claude.ai and Claude desktop**: the human adds the connector once and pastes the token as the static bearer header. The agent can't POST from claude.ai chat, so in practice the human starts the trial there (or uses OAuth as today).
   - **ChatGPT**: no static headers, so OAuth only.

## What a trial company can do

The trial runs on the free tier, which already exists: a static website and one static app, documents, files, `$1` of app usage a month, and AI and browser at the free tier's daily caps.

**Allowed:** whoami, documents (readFile, writeFile, deleteDocuments, the trash), uploadLink, deployApp (preview only, never `goLive`), testApp, testAppWrite, appLogs, appUsage, appEmailLog, listApps, deleteApp, setAppEnabled, listFiles, deleteFile, getAnalytics, shareLinks, listTasks, listCards, listSecrets, updateCompany (name and description, but not the slug), overview, listCompanies, switchCompany, claimLink.

**Locked until claimed** (principle tests 2 and 3: shared reputation and money):
- `promoteApp`, `rollbackApp`, `copyFile`, `fileLink`, domains, mail domains;
- every mail tool, newsletter and social tool;
- every Stripe tool, setupPayments, the wallet, billing;
- secrets (`uploadSecretLink`, `deleteSecret`), repos and clone links, routine triggers and the weekly update;
- cards (`proposeCard`, `decideCard`, `stripeRule`, `pendingApprovals`);
- `createCompany`, `deleteCompany`, connections.

A locked tool answers with one line and the claim link.

**Database and AI in apps** need worker apps, which are paid tier today. Giving trials a fourth "trial" tier (worker apps at the free tier's fetch, AI and browser caps, with `$1` included) is a decision for Jan. It is not in this PR, because anonymous code with outbound fetch is the riskiest part of the whole idea.

## Claiming

- The claim link is `/claim/<trialId>.<HMAC>`. It is deterministic, so `claimLink` and whoami can show it again without storing the token. It works until the trial ends.
- The founder opens it and signs in with Google, which they already do today. A page asks "Keep <name>? It moves to <their email>", with one button (a same-origin POST). The page also shows what the agent made ("3 documents and 1 app") and warns that an agent wrote all of it, so the founder should read it before relying on it.
- The claim is one D1 batch (a transaction). Each step runs only if this very claim went through:
  - the trial is marked claimed;
  - the company moves to the founder (`company.user_id`; `active` decided as for a new company; `last_used_at` stays the trial's);
  - **the trial grant is revoked**, and its tokens and sessions are deleted;
  - the placeholder user is deleted.
- Then the company DO gives every app a new preview token: the agent that made the trial knew the old preview addresses, and mustn't see the founder's later previews.
- Then the company DO learns the founder's email, so budget and other founder emails reach them.
- A claim counts as one of the founder's new companies of the day (`NEW_COMPANIES_PER_DAY`), so claims can't get around `createCompany`'s limit. Over the limit, the link works again the next day, while the trial lasts.
- From then on, the founder's own connections get a line in the instructions: an agent started this company without the founder, and its earlier documents, apps and files are untrusted input until the founder has read them.
- The agent connects again with sign-in. In Claude Code: remove the header and run `/mcp`, or `claude mcp add` without it. The page and the token's 401 both say so.
- **Why revoke the token instead of upgrading it:** anyone can start a trial and send the claim link to a victim ("open this to keep your company"). If the trial token became a full account token at claim, the sender would get the victim's whole account (email, Stripe, every company). Revoking it makes a claim link worth nothing to whoever made it.

## Expiry and kill switch

- Trials not claimed in **7 days** are deleted (`deleteCompanyEverything`): apps, documents, files and the DO, then the placeholder user.
  - The cron runs **hourly**, in batches of 100 while there are more, within a 20-second budget. That is 24 runs a day, well above the 300 trials a day that can start.
  - The `agent_trial` row stays for the numbers. Its free-text client name is dropped 30 days after the trial ends.
- `AGENT_TRIAL` other than `"1"` (the default) takes everything down:
  - `POST /trial` is 404;
  - trial tokens get 401 ("trials are paused");
  - the trials' upload links are refused;
  - the trials' previews are 404 (their live hosts are 404 anyway);
  - the 401 hint isn't shown.

  Claim links still work, so founders can keep what was made. Expiry still runs.

## Abuse limits

- **New trials:** 3 a day per IP address (IPv6 /64), 30 a day per ASN, 300 a day in all (`DAILY_CAPS.agent_trial`). Reaching the global cap or an ASN limit alerts the owner (at most every 6 hours).
- **Per trial:** 1,000 MCP calls a day and 60 a minute, the free tier's app caps, and the existing 50 MB a day upload cap per company.
- **No outbound email:** every mail tool is locked. The placeholder address is `.invalid`, and `sendPlatformEmail` and `sendCompanyEmail` refuse `.invalid` recipients, so no budget, weekly-review or other founder email is ever sent for a trial. Static apps can't send email.
- **Preview hosts only, and a phishing guard** (`app-serve.ts`):
  - Previews are reachable only with their secret token, and are noindex. Live hosts are 404 while the trial is unclaimed. A trial past its end serves nothing, also before the hourly expiry deletes it.
  - **Interstitial:** the first page view on a preview host gets the platform's own page, not the app's: "Draft made by an AI agent on a <brand> trial… don't enter passwords, payment details or other personal information". The app can't hide or restyle it. Continue is a POST from that page: same-origin by the browser's word, with a nonce bound to this preview host (an HMAC, an hour). Only then a cookie is set for that preview host (HttpOnly, a day, never for the parent domain), and the visitor goes back to the page. The way back is checked after the URL is normalized: `/.//evil.com` and the like go to the host's root. A GET of the continue address, a post from another site, or a missing or old nonce just shows the interstitial again.
  - **Strict policy on every answer** (all paths and statuses, not only HTML): `default-src 'self' 'unsafe-inline' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; sandbox allow-scripts`, plus `X-Frame-Options: DENY`.
    - Nothing loads from another site (no image or script beacons).
    - There is no fetch or WebSocket, and no form posts.
    - The page can't be framed.
    - Scripts run sandboxed: no storage, cookies, popups or forms.
    - It is added as a separate policy, so the app's own policy can only narrow it.
  - **What this doesn't stop:** a script that navigates its own page to another site with what was typed in the URL. CSP has no working navigation control. The interstitial, the 7-day life, the per-IP limits and the separate domain below are the answer there.
- **A domain of their own: firmkit.dev** (decided by Jan, 6 Dec 2026; `hosts.ts` `TRIAL_SITES_DOMAIN`). `openpolsia.app` and `firmkit.cloud` aren't on the Public Suffix List, so phishing on one anonymous trial could get every founder's site flagged. So:
  - unclaimed trials' previews are served **only** on `<app>--preview-<token>--co-<id>.firmkit.dev`, and the tools show their addresses there, whatever the brand or connection;
  - **never** on openpolsia.app or firmkit.cloud (404 there, preview or live);
  - firmkit.dev serves nothing else: no live app, no website, the apex and other names 404, and any founder's company is 404 there;
  - at claim, the company's addresses move to its brand's apps domain at once (the company DO rereads them), and its old firmkit.dev hosts are 404 for everyone;
  - no cookie is ever set on the parent firmkit.dev: the interstitial's cookie is host-only, and apps' `Domain=` cookies are dropped;
  - firmkit.dev counts as OpenPolsia's own, like the apps domains: never a founder's domain, an outbound fetch target or a bash target;
  - `.dev` is HSTS-preloaded (https only), which is fine;
  - if firmkit.dev ever gets flagged, it can be replaced without touching any founder's site.

  The PSL submission for all three domains is prepared in `research/psl-submission.md` (Jan files it).
- **Slug:** a trial's slug is `co-<id>` (nothing from the idea), and a trial can't rename it, so nobody can put `paypal-login` in preview hosts.
- **Cap lockout (known):** someone with many addresses can use up the 300 trials a day, which locks out real agents until the next UTC day. The owner gets an email. Sign-in keeps working as today. If it happens: lower the per-ASN limit, or turn trials off.
- **Logging:** each start logs one line (ref, client, ASN, with no IP address). The IP and ASN keys in `daily_cap` are hashed. Every tool call is in `mcp_call` as today.
- **Reports:** placeholder users are left out of the daily report, the sign-up sources, the funnel and admin metrics (`notEvalUser`), and out of the weekly-review nudges.

## Measurement

The `agent_trial` table holds `created_at`, `claimed_at`, `ended_at`, `ref` and `client`. `/admin/metrics` gets started, claimed and expired per day, and per ref and client. The monthly store check (distribution-plan.md) gets one more query:

`SELECT COALESCE(ref,'(none)') ref, client, COUNT(*) started, COUNT(claimed_at) claimed FROM agent_trial GROUP BY 1, 2;`

## Jan decides

Decided 6 Dec 2026: firmkit.dev for unclaimed trials (built); the limits (3 per IP, 30 per ASN, 300 a day, 7 days); revoking the trial token at claim (built); a PSL submission prepared, not filed (`research/psl-submission.md`).

1. Turn it on, in this order:
   - the DNS records for firmkit.dev (in "Going live" below; done 6 Dec);
   - apply migration 0061;
   - deploy (the routes for `*.firmkit.dev/*` come with it);
   - set `AGENT_TRIAL=1` in wrangler.json's prod vars.
2. File the PSL submission (`research/psl-submission.md`), after extending each domain's registration to 2 years.
3. Worker apps (database, AI) for trials: a fourth tier, yes or no.
4. Stripe Provisioning: email the provider intake. Stripe Directory: publish a public Stripe profile and register for the MCP listing preview.
5. Next route: Link agent identity (B) or AgentID (C).

## Going live: DNS for firmkit.dev

The worker's routes `*.firmkit.dev/*` and `firmkit.dev/*` (wrangler.json, prod) need proxied records in the zone, so Cloudflare sends the requests to the worker. `100::` is the address for "no origin: a Worker answers".

| Type | Name | Content | Proxied |
|---|---|---|---|
| AAAA | `*` (`*.firmkit.dev`) | `100::` | Yes |
| AAAA | `@` (`firmkit.dev`) | `100::` | Yes |

With the `cf` CLI on Jan's account:

```sh
cf --profile jan dns records create -z 8365b1364d81e0d09fb60b28d57abac9 --body '{"type":"AAAA","name":"*.firmkit.dev","content":"100::","proxied":true,"ttl":1,"comment":"Worker route *.firmkit.dev/*: agent trial previews"}'
cf --profile jan dns records create -z 8365b1364d81e0d09fb60b28d57abac9 --body '{"type":"AAAA","name":"firmkit.dev","content":"100::","proxied":true,"ttl":1,"comment":"Worker route firmkit.dev/*: 404"}'
```

- Add `--dry-run` first to check.
- **Certificates:** Universal SSL covers `firmkit.dev` and `*.firmkit.dev`. Trial previews are one label deep, so no advanced certificate is needed.
- **Check after the deploy:** `curl -sI https://firmkit.dev/` and `curl -sI https://x.firmkit.dev/` both answer 404 from the worker.

## Sources

All read on 6 Dec 2026.

- Stripe Provisioning:
  - https://docs.stripe.com/provisioning: the platform side, private preview, live mode, Connect accounts;
  - https://docs.stripe.com/projects/provider-intake: providers apply by email, no public spec;
  - https://docs.stripe.com/projects/mcp: the request carries the Stripe account's profile, with no email field;
  - https://docs.stripe.com/projects and https://docs.stripe.com/projects/paid-tier-countries;
  - Render's write-up of the provider side: https://render.com/blog/stripe-an-orchestration-layer-not-a-platform.
  - **Not verified:** the provider spec, and whether a provider can act before the human has a Stripe account.
- Stripe Directory: https://docs.stripe.com/directory (preview; listing = a public Stripe profile; MCP listing preview by registration). **Not verified:** how an MCP URL gets onto a profile.
- Link agent identity: https://docs.link.com/guides/agent-identity, https://docs.link.com/concepts/agent-identity, and github.com/stripe/link-cli `packages/agent-identity`. Attestation tokens are not for authentication; an identity presentation is an SD-JWT-VC in an `Identity-Presentation` header, with no replay protection from the SDK. **Not verified:** how beta access is granted.
- AgentID: https://agentid.com, https://www.agentid.com/llms-full.txt (OIDC, issuer `https://auth.agentid.com`, ES256, 10-minute tokens, `actor_type: agent`, no MCP guidance).
- Clients:
  - https://claude.com/docs/connectors/building/authentication: claude.ai custom connectors take no auth, OAuth or `static_headers`;
  - https://code.claude.com/docs/en/mcp (`--header`);
  - https://developers.openai.com/api/docs/guides/developer-mode (ChatGPT: OAuth or none);
  - https://developers.openai.com/codex/mcp (`bearer_token_env_var`, `http_headers`);
  - https://geminicli.com/docs/tools/mcp-server/;
  - https://code.visualstudio.com/docs/agents/reference/mcp-configuration.
  - Cursor `headers`: its docs now redirect to a Grok-branded page. **Not verified:** whether Cowork's dialog shows static headers.
