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
3. On our side we create a placeholder user (`trial-<id>@trial.invalid`, which never receives email), its company (`createCompanyRecord`, free tier), a grant (`client_id` `agent-trial`) and an access token that ends when the trial ends. There is no refresh token and no OAuth client row.
4. On every request, `mcp.ts` sees that it is a trial grant. Then:
   - tools/list and tools/call allow only `TRIAL_TOOLS`, plus `claimLink`;
   - the instructions say it is a trial, what is locked, and "give the founder the claim link now";
   - whoami carries `trial {expiresAt, claimUrl}`;
   - calls are capped at 1,000 a day.
5. Clients:
   - **Claude Code, Codex, Cursor, Gemini CLI, VS Code**: the agent does it all itself.
   - **claude.ai and Claude desktop**: the human adds the connector once and pastes the token as the static bearer header. The agent can't POST from claude.ai chat, so in practice the human starts the trial there (or uses OAuth as today).
   - **ChatGPT**: no static headers, so OAuth only.

## What a trial company can do

The trial runs on the free tier, which already exists: a static website and one static app, documents, files, `$1` of app usage a month, and AI and browser at the free tier's daily caps.

**Allowed:** whoami, documents (readFile, writeFile, deleteDocuments, the trash), uploadLink, deployApp (preview only), testApp, testAppWrite, appLogs, appUsage, appEmailLog, listApps, deleteApp, setAppEnabled, listFiles, deleteFile, getAnalytics, shareLinks, listTasks, listCards, listSecrets, updateCompany (name and description, but not the slug), overview, listCompanies, switchCompany, claimLink.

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
- The founder opens it and signs in with Google, which they already do today. A page asks "Keep <name>? It moves to <their email>", with one button (a same-origin POST).
- The claim then:
  - moves the company to the founder (`company.user_id`, `active` decided as for a new company);
  - writes the founder's email into the company DO, so budget and other founder emails reach them;
  - marks the trial claimed and deletes the placeholder user;
  - **revokes the trial token**.
- The agent connects again with sign-in. In Claude Code: remove the header and run `/mcp`, or `claude mcp add` without it. The page and the token's 401 both say so.
- **Why revoke the token instead of upgrading it:** anyone can start a trial and send the claim link to a victim ("open this to keep your company"). If the trial token became a full account token at claim, the sender would get the victim's whole account (email, Stripe, every company). Revoking it makes a claim link worth nothing to whoever made it.

## Expiry and kill switch

- Trials not claimed in **7 days** are deleted by the daily cron (`deleteCompanyEverything`): apps, documents, files and the DO, then the placeholder user. The `agent_trial` row stays for the numbers.
- `AGENT_TRIAL` other than `"1"` (the default):
  - `POST /trial` is 404;
  - trial tokens get 401 ("trials are paused");
  - the 401 hint isn't shown;
  - claim links still work, so founders can keep what was made;
  - expiry still runs.

## Abuse limits

- **New trials:** 3 a day per IP address (IPv6 /64), 30 a day per ASN, 300 a day in all (`DAILY_CAPS.agent_trial`). Reaching the global cap or an ASN limit alerts the owner (at most every 6 hours).
- **Per trial:** 1,000 MCP calls a day and 60 a minute, the free tier's app caps, and the existing 50 MB a day upload cap per company.
- **No outbound email:** every mail tool is locked. The placeholder address is `.invalid`, and `sendPlatformEmail` and `sendCompanyEmail` refuse `.invalid` recipients, so no budget, weekly-review or other founder email is ever sent for a trial. Static apps can't send email.
- **Preview hosts only, and a phishing guard:**
  - previews are reachable only with their secret token, and are noindex;
  - an unclaimed trial's preview pages also get a top banner ("Draft made by an AI agent on a <brand> trial. Don't enter passwords or payment details here.");
  - they get `Content-Security-Policy: form-action 'none'; connect-src 'self'`, so a page can't post a form, or fetch with what was typed, to another site.
- **Slug:** a trial can't rename its slug, so nobody can squat `paypal-login` in preview hosts; the slug is derived from the idea plus an id.
- **Logging:** each start logs one line (ref, client, ASN, with no IP address). The IP and ASN keys in `daily_cap` are hashed. Every tool call is in `mcp_call` as today.

## Measurement

The `agent_trial` table holds `created_at`, `claimed_at`, `ended_at`, `ref` and `client`. `/admin/metrics` gets started, claimed and expired per day, and per ref and client. The monthly store check (distribution-plan.md) gets one more query:

`SELECT COALESCE(ref,'(none)') ref, client, COUNT(*) started, COUNT(claimed_at) claimed FROM agent_trial GROUP BY 1, 2;`

## Jan decides

1. Turn it on (`AGENT_TRIAL=1` in wrangler.json's prod vars), after the security review and migration 0061.
2. The limits: 3 per IP, 30 per ASN and 300 a day; 7 days.
3. Worker apps (database, AI) for trials: a fourth tier, yes or no.
4. Revoking the trial token at claim (secure) against keeping the agent connected (smoother).
5. Stripe Provisioning: email the provider intake. Stripe Directory: publish a public Stripe profile and register for the MCP listing preview.
6. Next route: Link agent identity (B) or AgentID (C).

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
