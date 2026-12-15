# MCP for outside agents: plan

Plan of 4 December 2026, from the code (`main` at `34305ee`). Roadmap: "MCP for outside agents" (Multiplayer, item 10). Identity and roles: research/multiplayer-and-team.md (Firmkit company files).

## Goal

Claude Code, Claude, Cursor and other agents connect to one company and use what OpenPolsia set up for it: apps with their own databases, files, crons, Git repos, Stripe in test mode, analytics and logs. There is no chat with the company AI in between, and no LLM runs on our side.

The first job it must do well: "deploy this folder as an app of my company", from a coding agent on a laptop. Today only the company AI can deploy, and repo clones are read-only.

## Decided (4 December 2026)

1. An agent with the Build preset may put an app live (`promoteApp`) without a card. A person is driving the agent, and rollback is one call.
2. Free companies get the Read preset and static apps only.
3. OAuth first, so Claude Code, claude.ai and Claude desktop all connect the same way from the first release. Personal tokens come later, only if scripts or CI need them.
4. MCP is included in the existing plans. App usage counts toward the monthly budget as now.

## Decided (6 December 2026): one access level, full

The founder's decision: "i dont see the point in read/build, rm those, just full access is the only one", and outside agents should do everything he can ("im not afraid of prompt injection, i have many such tools in claudecode"). A person drives the agent, as with Claude Code's own tools. So:

1. One access level, full. The Read and Build presets are gone. Grants made for them were revoked (migration 0040); the founder connects again once.
2. Free companies get the same tools. Each tool keeps its own plan checks, as for the company AI (a free company deploys static apps only; live Stripe needs the founder's Stripe verification).
3. What moved in, done directly, with no card:
   - Email: `listMail`, `readMail`, `sendMail`, `draftReply`, `markNoReply`, `sendMessage`. The same daily limit and dry run as the AI; mail from outside stays between untrusted markers. A message from `sendMessage` is labelled as the outside agent's in the chat.
   - Secrets: `uploadSecretLink` and `deleteSecret` (MCP only), with the dashboard's names, checks, encryption and limits. `uploadSecretLink {name}` returns a one-time URL: the founder pastes the value in the browser (signed in as the company's owner), or the agent's shell sends it with curl from stdin (`src/mcp-secret.ts`). The value never goes through the chat and is never in an answer, the call log, a chat note or an error. (Until 6 Dec 2026 this was `setSecret {name, value}`; see research/mcp-only.md, step 2.) `requestSecret` isn't needed.
   - Domains: `checkDomain`, `assignDomain`.
   - `updateCompany`.
   - Live Stripe: `stripeRead {mode, path}` and `stripeWrite {mode, method, path, body?}` (MCP only; until 6 Dec 2026 one `stripeRequest`, still accepted from cached tool lists), Stripe's own API through the same proxy and keys as the AI's `$STRIPE_KEY` and `$STRIPE_LIVE_KEY`. Test mode and live reads are sent at once; since 6 December 2026 every live write waits for the founder's click on a one-use confirm link (`src/stripe-approval-link.ts`), for the connector directories. So does allowing an app a kind of live request (an app rule card, or `stripeRule` allow): otherwise the agent could write an app that asks, allow it and run it. Live app writes the proxy doesn't gate (prices, products, payment links, customers) still go through; a known gap. The platform's limits still apply: the live refund caps per day and currency, the allowlist, the refused parameters. The founder still gets an email for every live refund and dispute. `stripeBranding` changes live mode at once too.
4. Still never over MCP:
   - `decideCard`: cards are what the company AI and apps ask the founder; only the founder decides them, on the dashboard.
   - `createTask`, `editTask`: a task runs the company AI with all its tools. An outside agent's text never becomes one.
   - `restoreAppDb` (a founder-only card), `deleteRepo`.
   - `justBash`, `webFetch`, `webSearch`: the agent has its own shell and web.
   - `generateImage`: it costs us money.
5. OAuth: one scope, `full`. A client that asks for an old scope (`read`, `build`) still signs in, with full access.
6. Every write still adds a line to the company chat (a secret by name only; a Stripe request by method and path only), and the call log masks secret values and Stripe request bodies.

The sections below are the plan of 4 December; where they speak of Read and Build, the decisions above replace them.

## Principles

- **One implementation.** MCP tools are the company AI's own tools (`scopedTools` in `src/llm-operator.ts`) under new scopes, run by the company DO. Every limit, meter, budget, trash and preview-first rule applies unchanged.
- **A connection never has more rights than the person.** A grant belongs to one user and one company, with a preset (Read or Build). On every call we check in D1 that the user still owns the company.
- **What reaches other people waits for a person.** Email, messages, live money, DNS and secrets stay in the dashboard. Over MCP these become cards in "Needs you", as for the company AI.
- **Everyone sees what an outside agent did.** Each write shows as a line in the company chat, so the founder and the company AI know about it (otherwise the AI and the outside agent undo each other's work).

## How it works

- **Endpoint:** `POST https://openpolsia.com/mcp` (MCP Streamable HTTP, stateless: JSON responses, no SSE, no session). The grant decides the company, so one company is one MCP server in the client. Two companies means connecting twice.
- **Handler:** about 200 lines in the worker, written by hand. It does `initialize`, `tools/list`, `tools/call` and `ping`, and nothing else. There are no MCP SDK or agents dependencies on the server. A check script runs the official SDK client against it (`npm run check:mcp`).
- **Execution:** the worker checks the access token, then calls the company DO's RPC `mcpCall({userId, grantId, client, preset}, name, args)`. The DO builds `scopedTools` with `toolScope: "mcp_read" | "mcp_build"` and `runBy: "mcp:<client>"`, and runs the tool's `execute`. Results go back as MCP `text` content (JSON). Untrusted content (app logs, query rows) keeps the markers the AI already gets.
- **Tool descriptions:** the same ones the AI gets. Where they speak to "you, the company AI", a short MCP preface in `initialize.instructions` sets the context (the founder's agent, no chat, cards for the human steps).
- **Cost:** MCP calls use no AI, so they cost no credits. What apps use is metered and counted toward the company's budget as now.

## Auth: OAuth 2.1

- **Server:** `@better-auth/oauth-provider` (a separate package at 1.7.29, matching our `better-auth`; the core package has no `mcp()` plugin, contrary to the multiplayer research). Fallback: `@cloudflare/workers-oauth-provider`.
- **What MCP clients need, and the provider serves:**
  - a 401 from `/mcp` with `WWW-Authenticate` pointing to `/.well-known/oauth-protected-resource`;
  - authorization server metadata;
  - PKCE (S256 only);
  - dynamic client registration and Client ID Metadata Documents;
  - the `resource` parameter, with tokens only valid for `https://openpolsia.com/mcp`.
- **Sign-in:** the user signs in with Google as on the dashboard (`googleSignInRedirect`, the state cookie fix of #100), then sees our consent page.
- **Consent page** (on openpolsia.com, owner session only):
  - Shows the client's name and where it sends the user back to.
  - The user picks one of their companies, and Read or Build (free companies: Read only).
  - The page lists in one line what the agent can and can't do.
  - It's protected against framing and cross-site posts (the existing `isCrossSiteWrite` and a `frame-ancestors 'none'` header).
- **Tokens:**
  - Access tokens last 1 hour; refresh tokens 30 days, rotated on use. Both are stored hashed.
  - A grant (`mcp_grant`: id, user, company, preset, client id and name, created, last used, revoked) ties them together.
  - Revoking a grant kills its tokens at once.
  - Deleting the company or a change of owner revokes its grants.
- **Dashboard:** under the company, "Connected agents": one row per grant (client, preset, last used) with Revoke.
- **Clients:**
  - Claude Code: `claude mcp add --transport http openpolsia https://openpolsia.com/mcp`, then sign in from `/mcp`.
  - claude.ai and Claude desktop: add a custom connector with the same URL.
- **Later:** personal tokens for scripts and CI, only when someone asks. With multiplayer, the preset is capped by the member's role (see the multiplayer research).

## Presets

**Read**
- `whoami` (new): company, slug, plan, addresses, budget used.
- `readFile`, `listApps`, `appLogs`, `appUsage`, `appScriptRuns`, `queryAppDb`, `testApp` (GET and HEAD only, as in `admin_read`), `getAnalytics`.
- `listTasks`, `listCards`, `repoHistory`, `repoCloneLink`, `stripeStatus`, `stripeEvents`, `listSecrets` (names only), `listTrash`.

**Build** (trial and paid companies) = Read, plus:
- `uploadLink` (new, below), `writeFile`.
- `deployApp`, `promoteApp`, `rollbackApp`, `testApp` (all methods).
- `runAppScript` (preview first, as now), `runAppCron`.
- `createRepo`, `commitFolder`, `restoreFromRepo`.
- `deleteApp`, `deleteDocuments` and `restoreFromTrash` (all go to the trash, so they can be undone).
- `stripeTestEvent`, and `setupPayments` in test mode.
- `proposeCard`, `createTask`, `editTask`.

A free company's Build request gets Read, with a line saying why. Its `deployApp` (when it later has Build) still only takes static apps, as today.

**Never over MCP (v1)**

On 6 December 2026 email, secrets, domains, `updateCompany` and live Stripe moved into the one full access level, by the founder's decision (above). What stays out since then: `decideCard`, `createTask`, `editTask`, `restoreAppDb`, `justBash`, `webFetch`, `webSearch`, `generateImage`. The v1 list as it was:
- `sendMail`, `draftReply`, `sendMessage`, and reading mail (`listMail`, `readMail`). Email is the founder's, and it's the biggest prompt-injection surface.
- `decideCard`: a person decides cards in the dashboard.
- `requestSecret`: secret values are set in the dashboard. The agent uses them by name, as the AI does.
- `assignDomain`, `checkDomain` (DNS), `updateCompany`, `restoreAppDb` (already a founder-only card).
- Live Stripe actions that move money (already cards).
- `justBash`, `webFetch`, `webSearch`, `generateImage`: the agent has its own shell and web, and `generateImage` costs us money.

## The one new tool: `uploadLink`

Files never go through the agent's context. A tool call's arguments are text the model writes out, so a folder sent as tool arguments costs tokens for every byte: a 500 KB image is about 670 KB of base64, hundreds of thousands of tokens. Over MCP the agent only gets a link, and its own shell sends the bytes.

`uploadLink {folder, replace?: boolean}` returns a one-time upload URL for any folder of the company's documents: `apps/blog/` for an app, but also `research/`, `brand/` or the root. An app is just a folder under `apps/`, so nothing here is specific to apps.
- Valid 15 minutes, for one upload, for this grant and this folder only. At most 50 MB, counted toward the company's 50 MB a day.
- A folder: `tar czf - -C ./dist . | curl -sS -T - '<url>'`. One file: `curl -sS -T hero.jpg '<url>?path=images/hero.jpg'`.
- We unpack it under the folder with the rules the AI's bash already has: text and .png/.jpg/.webp files become documents (up to 1.9 MB each, the folder limits apply). Other binary or larger files (PDF, zip, fonts, video) go to company files at the same path, as the Files API does; an app that needs them reads them with `env.FILES`.
- With `replace`, documents in that folder that aren't in the upload go to the trash as one entry.
- The answer lists what was saved and what wasn't, and why (the `saved` / `notSaved` format of `justBash`).
- Files in an app folder are online after the next `deployApp`, with the app's own limit (10 MB paid, 2 MB free).
- The MCP preface describes the usual flow for an app: `uploadLink` for `apps/<app>/`, upload with curl, `deployApp` (preview), `testApp`, `promoteApp`.

`writeFile` stays for changing one text file. Clients without a shell (claude.ai, Claude desktop) use `writeFile` for text they write themselves; they can't upload a folder or an image, and that's fine for v1.

A Git push to the repos host (receive-pack) is the same idea with history. It's a bigger piece of work (writes, auth and limits on the Git host): after v1, if people ask for it.

## Limits

- Per grant: 60 calls a minute and 3,000 a day. Uploads: 50 MB a day per company.
- At most 10 active grants per company. OAuth client registrations are rate-limited per IP.
- Everything else is the app runtime's existing limits and the monthly budget.

## Visibility and audit

- Every call is written to `mcp_call` in D1: at, company, grant, client name, tool, a short summary of the arguments with secrets masked, ok or error, ms. Kept 30 days.
- Every write also adds a system line to the company chat, for example "Claude Code (MCP) deployed `blog` to preview". The company AI then sees it in its context, and the founder sees it in the chat.
- `/admin/metrics`: MCP calls a day, by tool, and grants made and revoked.

## Steps

1. **OAuth and Read** (M):
   - The OAuth provider, consent page, `mcp_grant`, "Connected agents" with Revoke.
   - The `/mcp` endpoint with the `mcp_read` scope, `whoami`, `mcp_call` logging.
   - `check:mcp`: the official SDK client runs the whole OAuth flow against `wrangler dev` (fake Google sign-in), then lists and calls tools. It also checks that a revoked grant, another person's company and an expired token are all refused.
   - Independent review: auth and security.
   - Try it: connect Claude Code and claude.ai, ask about the company's apps and logs.
2. **Build** (S–M):
   - `mcp_build`, `uploadLink` and its upload endpoint (tar.gz unpacking), chat lines for writes, rate limits.
   - Dogfood: deploy `blog` and `placedwork` from Claude Code, each with its own database or cron where it fits.
   - Independent review: data deletion and Stripe test mode.
3. **Docs and page** (S): `openpolsia.com/mcp` (what it is and how to connect it), README, POSITIONING ("run us from your own agents").

Step 1 takes about a week and a half, step 2 about a week.
