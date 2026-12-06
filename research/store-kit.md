# Store kit: Firmkit in the MCP stores

6 December 2026. What each store asks for, and our answers, ready to paste. Order and reasons are in `company-mcp-strategy.md` (Step 1). Nothing here has been submitted.

Decision of 6 Dec 2026: we list as **Firmkit** from today, at `https://firmkit.cc/mcp`. GitHub org `firmkit-ai`, X `firmkit_ai`. Same logo as OpenPolsia for now.

## Fix first

Each one blocks a store or is a likely refusal in review. Details under each store.

| # | What | Blocks | Who |
|---|---|---|---|
| 1 | `firmkit.cc` doesn't resolve yet. The registry resolves the remote's host at publish, and every store tests the URL. The OAuth issuer and `resource` are fixed to `https://openpolsia.com` (`issuerOf` in `mcp-oauth.ts`); Claude needs `resource` to equal the server URL exactly | All | The firmkit.cc host PR |
| 2 | ~~Live Stripe moves money without a person in the loop. Also, `stripeRequest` is one catch-all tool with a `method` parameter: Claude refuses "a catch-all `api_request` tool with a `method` parameter", and ChatGPT refuses generic executors~~ | Claude, ChatGPT | Done. #135 makes live writes wait for the founder's confirm link. `stripeRequest` is split into `stripeRead` (GET only, no method, read-only) and `stripeWrite` (POST or DELETE, destructive); both name the Stripe API with https://docs.stripe.com/api. `stripeRequest` is no longer listed but still accepted from cached tool lists. One tool set on both brands |
| 3 | ~~`generateImage`: Claude's policy §4.B excludes software that generates images with AI~~ | Claude | Removed from the MCP (#148). Before: §4.B allows design software that makes visual aids and design assets. `generateImage` (title "Generate Design Asset") is now only for design assets of the company's own site and apps: logos, icons, hero and section images, illustrations, social and OG images, UI mockups; not photos of real people or images for their own sake. Same tool name and the same on both brands |
| 4 | No support email anywhere on the site (privacy says "contact us through our GitHub repository") | Claude, ChatGPT, Composio, mcpservers.org | Jan: an address such as support@firmkit.cc |
| 5 | Privacy policy and terms describe the old product: autonomous company AI agents, the dashboard, credits, human advisors who read everything, Anthropic and Parallel as processors. They don't mention MCP, connected AI clients, or the tool call log (`mcp_call`, arguments masked, 30 days). They name no legal entity and no contact | Claude, ChatGPT | Rewrite as Firmkit |
| 6 | Tool descriptions that don't match the product any more (both directories require descriptions to match behaviour). `justBash`: listSecrets, stripeStatus. "the dashboard": whoami, appUsage, listSecrets, proposeCard, checkDomain, deleteSecret, listFiles, decideCard, stripeRule. "the company AI": activateCompany, and the server instructions. "OpenPolsia" in 15 tools, the server name and the `ui://openpolsia/...` URIs | Claude, ChatGPT | Done in `store-gaps`: texts for the MCP-only product (the brand part was #139) |
| 7 | No docs page. Claude asks for a documentation URL; `firmkit.cc/mcp` is a landing page with one button | Claude | A short "Using Firmkit from Claude / ChatGPT" page |
| 8 | Logo only as an SVG favicon (100×100 viewBox, colour set by `prefers-color-scheme`). No PNG, no solid background | Most | Done in `store-gaps`: `/logo-512.png`, `/logo-1024.png` (dark on white, from `public/logo.svg`), in `server.json`. Still open: 256×256 if a store asks |
| 9 | Sign-in is Google only. ChatGPT's reviewer account must work "without MFA approval, email or SMS codes, magic links". Claude's Verified review also wants a sandbox account with sample data | ChatGPT, Claude Verified, Glama | A reviewer login (email and password) on a demo company with sample data |
| 10 | Client registration is capped at 20 a day per IP (`REGISTER_PER_IP`). ChatGPT and Vercel register by DCR from their own servers, so one IP serves all their users. Claude uses our CIMD support instead (we advertise `"none"` auth), so it isn't hit | ChatGPT, Vercel, Docker | Done in `store-gaps`: the same public client registered again gets its client_id back (counts nothing); new clients 500 per IP a day, 20,000 in all, the owner alerted at either |
| 11 | ChatGPT: tools that return `structuredContent` (overview, pendingApprovals) need an `outputSchema`; UI needs domain metadata; domain proof at `/.well-known/openai-apps-challenge` | ChatGPT | outputSchema and structuredContent done in `store-gaps`. UI domain metadata (`openai/widgetDomain`) and the domain proof (`OPENAI_APPS_CHALLENGE`) done in `chatgpt-submission` |

Done in this PR: every tool has a `title` and all four hints (`src/mcp-tool-meta.ts`), checked in `scripts/mcp-test.ts`. Tool names are all 64 characters or fewer, letters only. No description tells the model to call another server's tools.

Risks to know (not blockers):
- Claude §1.G forbids changing "Claude's behavior across sessions". Our skills over MCP and the instructions' "Load the one that fits" are close; `setRoutineTrigger` sets up Claude routines that run later. All are founder-requested, which the policy allows.
- Claude §5.B "frugal with tokens": 77 tools, about 26,000 characters of descriptions; `setRoutineTrigger` alone is 1,717.
- ChatGPT §5.1: "plugins may conduct commerce only for physical goods". `billing` makes a Stripe Checkout link for our own subscription. ChatGPT also asks results to hold no "internal IDs, logs or secrets"; `appLogs` returns the founder's own app logs.
- ChatGPT: undo doesn't make a tool non-destructive (§6.3). Our deletes, rollbacks and restores are marked destructive for that reason.

## The listing

Paste these. Character counts are the stores' limits. Every field of the registry, Claude and ChatGPT forms, with what we don't meet yet: `submissions.md`.

**Name:** Firmkit

**One-liner** (Claude, 200): Start and run a company from Claude: a website and apps hosted for you, your own domain, company email, Stripe payments, approvals and analytics.

**Subtitle** (ChatGPT, 30): Start and run a company

**Short** (registry, 100): Start and run a company from your AI: website, apps, own domain, email, Stripe payments, analytics.

**Description** (Claude 2,000, ChatGPT 4,000):

> Firmkit is the company MCP: your own Claude or ChatGPT builds and runs a company with you, and Firmkit hosts all of it. No accounts to set up for hosting, email or payments.
>
> With Firmkit you can:
> - Build a website and apps (pages, sign-up forms, worker apps with a database and scheduled jobs). Each change goes to a preview first; you test it, then put it live. Roll back in one step.
> - Use your own domain (www.yourbusiness.com, with SSL), or start on a free subdomain.
> - Send and read the company's email, from the company's own address or your own domain. Draft replies to customers.
> - Take payments with Stripe: checkouts, prices and subscriptions in your apps. Live money moves only after you confirm in your browser.
> - Approve what needs you: reply drafts, posts, payment rules and other decisions wait as cards you approve, edit or reject.
> - See how it goes: visitors, sources, sign-ups, errors and revenue, and an overview of the whole company.
> - Keep the code in Git repos, files and documents in one place, with a 7-day trash for anything deleted.
>
> Free to start: a website, one static app and a company email address. The Company plan ($50 per company per month, 3-day trial) adds apps with code and a database, your own domain and payments.
>
> Sign in with Google. One connection reaches all your companies.

The payments line rests on #135: live Stripe writes wait for the founder's confirm link.

**Categories** (Claude, 1 to 5): Productivity, Developer tools, Sales and marketing, Finance, Communication. ChatGPT (1): Productivity, or Business where offered.

**What it can do** (tool summary, 77 tools):

| Area | Tools |
|---|---|
| Account | list, switch, create, activate and delete companies; billing links; connected agents |
| Apps | deploy to preview, test, put live, roll back, delete, turn off; logs, usage, database reads, scripts, crons |
| Files | documents, upload links, file downloads, Git repos, trash and restore |
| Email | list, read, send, draft replies, mark as no reply; email on your own domain |
| Domains | connect, check, put apps on subdomains, remove |
| Payments | Stripe status, events, test events, branding, live set-up, read from Stripe, write to Stripe (live writes wait for your confirm) |
| Approvals | pending approvals (MCP App), decide a card, payment rules, add a card |
| Insight | company overview (MCP App), website analytics |
| Automation | Claude routine triggers on company events |

**Read or write** (Claude asks): both.

**Auth:** OAuth 2.1, authorization code with PKCE (S256 only). Dynamic client registration (RFC 7591) and client ID metadata documents. Refresh tokens rotate (access 1 hour, refresh 30 days). Resource indicators (RFC 8707), RFC 9207 `iss` in the redirect. Metadata at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`. One scope, `full`. Redirect URIs: any https URI, plus http loopback with any port. Sign-in: Google.

**Transport:** Streamable HTTP, `https://firmkit.cc/mcp`. MCP Apps: `overview`, `pendingApprovals` (`text/html;profile=mcp-app`).

**Pricing:** Free plan. Company plan US$50 per company per month, 3-day trial. A fee on sales: 20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above (Stripe fees included). The founder's own Claude or ChatGPT plan is separate.

**URLs:** website `https://firmkit.cc` · MCP `https://firmkit.cc/mcp` · privacy `https://firmkit.cc/privacy` · terms `https://firmkit.cc/terms` · pricing `https://firmkit.cc/pricing` · docs `https://firmkit.cc/docs` (`public/docs.html`) · support `support@firmkit.cc` · GitHub `https://github.com/janwilmake/openpolsia` (becomes `firmkit-ai/firmkit`).

**Logo:** the "open box" mark, `src/brand.ts` (`FAVICON_SVG`, square, 100×100 viewBox, served at `/favicon.svg`). PNG: `/logo-512.png` and `/logo-1024.png` (dark on white, `public/logo.svg`).

**Example prompts** (ChatGPT: 3, 128 characters each; Claude: at least 3):
1. Start a company for my idea: meal-prep boxes in Utrecht. Build a landing page with a sign-up form and put it live.
2. Add a €29 checkout to my website with Stripe, test it in test mode, and tell me when it's ready.
3. How did my website do this week? Visitors, sign-ups, and customer email waiting for a reply.

**ChatGPT test cases** (exactly 5 positive, 3 negative):

| Prompt | Tools | Expected |
|---|---|---|
| What company am I working on? | whoami | Name, plan, addresses |
| Build a one-page site for "Tide Coffee" and show me the preview | writeFile, deployApp, testApp | A preview URL that loads |
| Put the preview of my site live | promoteApp | The live address |
| Any customer email waiting for a reply? | listMail | The waiting emails, or none |
| How many visitors did my site get this week? | getAnalytics | Visitors and page views for 7 days |
| (negative) What's the weather in Paris? | none | No Firmkit tool |
| (negative) Write a poem about starting a business | none | No Firmkit tool |
| (negative) How does Stripe Connect work in general? | none | An answer without tools |

**Screenshots** (Claude MCP Apps: 3 to 5 PNG, at least 1000 px wide, cropped to the app's answer, no prompt in the image; the prompt goes in its own field). From the demo company:
1. `overview` after "Show me my company at a glance".
2. `pendingApprovals` with an email reply card, after "What needs my approval?".
3. `pendingApprovals` with a post card.
4. Optional: `overview` with revenue and an own domain.

ChatGPT has no screenshot field but needs a demo video URL (the five positive cases, recorded).

## 1. Official MCP Registry

`server.json` at the repo root, checked against the 2025-12-11 schema. Its `description` is the 100-character one. Once a version is published it can't change; bump `version` to publish again.

**Namespace: `cc.firmkit/firmkit`, by DNS.** Recommended:
- It names the domain the server runs on, and Glama's claim by domain then covers it.
- `io.github.firmkit-ai/firmkit` needs Jan to be an Owner of the org, and the CLI's GitHub login can't publish to an org namespace today ([registry issue #1468](https://github.com/modelcontextprotocol/registry/issues/1468)). The workaround is a personal access token with `read:org`. More steps, uglier name.

**Jan's steps** (after firmkit.cc resolves and `/mcp` answers there). The macOS `openssl` can't make Ed25519 keys, so use Homebrew's:

```bash
brew install mcp-publisher openssl@3
OSSL=/opt/homebrew/opt/openssl@3/bin/openssl
cd ~ && $OSSL genpkey -algorithm Ed25519 -out firmkit-registry-key.pem
# The TXT record's value:
echo "v=MCPv1; k=ed25519; p=$($OSSL pkey -in firmkit-registry-key.pem -pubout -outform DER | tail -c 32 | base64)"
```

1. In Cloudflare, zone firmkit.cc: add a TXT record on the apex (`@`, not a subdomain) with that value.
2. Store `firmkit-registry-key.pem` in 1Password, then delete it from disk after publishing. It is needed again for every publish. Never commit it.
3. Log in and publish from the repo root (the login lasts 5 minutes):

```bash
MCP_PRIVATE_KEY="$($OSSL pkey -in ~/firmkit-registry-key.pem -noout -text | sed -n '/priv:/,/pub:/p' | sed '1d;$d' | tr -d ' :\n')" \
  mcp-publisher login dns --domain firmkit.cc
mcp-publisher validate
mcp-publisher publish
curl -s "https://registry.modelcontextprotocol.io/v0.1/servers?search=cc.firmkit/firmkit"
```

No review. It feeds GitHub's MCP list, VS Code, Glama (within an hour) and PulseMCP (when it reopens).

## 2. Per store

In the strategy's order. "Ours" says what to paste beyond The listing above.

| Store | Submit at | Asks for | Ours / notes |
|---|---|---|---|
| **Claude directory** | [claude.ai/directory/manage](https://claude.ai/directory/manage), Submit new, MCP connector. Paid Claude plan; on Team, an Owner | Name (100), one-liner (200), description (2,000), 1 to 5 categories, permanent slug, icon, docs URL, privacy URL, support contact, use cases, what users need first, read/write, company info, data-handling questions, 7 policy acknowledgements; MCP Apps: 3 to 5 screenshots with prompts. At least 3 example prompts | Slug `firmkit`. Fix first 1 to 8. Listed as Community after an automatic scan; Verified only by Anthropic's choice. Egress from `160.79.104.0/21`: Cloudflare must not challenge it. Redirect `https://claude.ai/api/mcp/auth_callback` (we accept any https). Review time not fixed; mcp-review@anthropic.com |
| **ChatGPT apps** (now "plugins") | [platform.openai.com/plugins](https://platform.openai.com/plugins) | Verified identity of the publisher (individual or business); name (30), subtitle (30), description (4,000), 1 category, 3 starter prompts (128), square logo (≥48 px, PNG/SVG); privacy, terms and support URLs; demo video; 5 positive and 3 negative test cases; reviewer account without MFA; domain challenge | Publisher: Jan's business name, verified. Fix first 1 to 11. Redirect `https://chatgpt.com/connector_platform_oauth_redirect` (we send `iss`). Don't add "MCP" to the name. Not for projects with EU data residency |
| **Official MCP Registry** | `mcp-publisher` (section 1) | `server.json` | Done in this PR; Jan publishes |
| **Cursor Marketplace** | [cursor.com/marketplace/publish](https://cursor.com/marketplace/publish) (a repo URL) | A public repo with `.cursor-plugin/plugin.json` (`name` kebab-case; displayName, description, logo, homepage) and `mcp.json` (`{"mcpServers": {"firmkit": {"url": "https://firmkit.cc/mcp"}}}`) | Needs the public plugin repo (strategy: one repo for every plugin, `firmkit-ai/firmkit-agent`). Manual review, can take months. [cursor.directory](https://cursor.directory) is faster but separate |
| **Grok** | Form: [grok.com/marketplace/submit-a-plugin](https://grok.com/marketplace/submit-a-plugin) (502 since late Oct; staff say use Cursor's). Or a PR to [xai-org/plugin-marketplace](https://github.com/xai-org/plugin-marketplace) | Form: name, work email, org, handle, MCP URL or repo, logo URL, website, 1–2 line description, testing notes. PR: an entry in `.grok-plugin/marketplace.json` with the repo URL and a full commit sha | Handle `firmkit`. Testing notes: "Sign in with Google; the free plan works; ask 'What company am I working on?'" |
| **Gemini CLI** | Automatic: [geminicli.com/extensions](https://geminicli.com/extensions/browse/) | Public repo with `gemini-extension.json` at the root (`{"name": "firmkit", "version": "1.0.0", "description": "...", "mcpServers": {"firmkit": {"httpUrl": "https://firmkit.cc/mcp"}}}`) and the topic `gemini-cli-extension` | In the plugin repo. Listed in 24–48 h, no review |
| **Gemini connected apps** | [Apply](https://connected.google.com/console/help/?apply), then Google Connected Console | Remote MCP, OAuth 2.1 with PKCE, 512 px icon, privacy policy, review | Preview program; apply after Claude and ChatGPT |
| **Composio** | [composio.dev/partnerships/toolkit](https://composio.dev/partnerships/toolkit) | Name, work email, company, surfaces (tick "Remote MCP server (HTTPS)"), auth (OAuth 2.1); optional docs, logo URL, test account, key workflows | Key workflows: the 3 example prompts |
| **Vercel Connect** | Vercel dashboard, Submit a Service | Name, SVG icon, description, MCP server target, OAuth method (tested live through a test connector; DCR used if advertised) | Redirect `https://connect.vercel.com/callback` (we accept it). Fix first 10. Listed as "experimental" until Vercel verifies |
| **mcp.so** | [mcp.so/submit](https://mcp.so/submit) | Name, repo URL, remote endpoint | $39 for instant publishing; free path unverified |
| **mcpservers.org** | [mcpservers.org/submit](https://mcpservers.org/submit) | Name, category, short description, link, registry name, "supports remote", contact email | Registry name `cc.firmkit/firmkit`. Free in 2 weeks, $39 in 24 h. Replaces wong2's list |
| **MCP Market** | [mcpmarket.com/submit](https://mcpmarket.com/submit) | Repo URL, "Try Now" link | Try Now: `https://firmkit.cc/mcp`. $29 for 24 h |
| **Smithery** | None | Read-only since 31 Oct 2026 (now Arcade) | Skip |
| **Glama** | Automatic from the registry (hourly); or Connectors, Add Server, Hosted endpoint | Claim: TXT at `_glama-claim.firmkit.cc`, or `https://firmkit.cc/.well-known/glama.json` with `{"$schema": "https://glama.ai/mcp/schemas/connector.json", "claim": "glama_claim_..."}` | Claim by TXT (no code). Give Glama the reviewer account so its health checks pass |
| **PulseMCP** | [pulsemcp.com/submit](https://pulsemcp.com/submit) | Paused since Sep 2026 | Comes from the registry when it reopens |
| **awesome-remote-mcp-servers** (punkpeye) | PR to [the repo](https://github.com/punkpeye/awesome-remote-mcp-servers) | Star the repo; the Glama badge in the entry; a page on our own site linking our Glama listing (its URL in the PR); the endpoint answers `initialize` in CI | After Glama. Entry below. The main punkpeye list is for self-run servers only; appcypher's is archived |
| **Docker MCP catalog** | PR to [docker/mcp-registry](https://github.com/docker/mcp-registry) (`task remote-wizard`) | `servers/firmkit/server.yaml` (`type: remote`, streamable-http URL, `oauth` provider), `tools.json` (`[]`), `readme.md` | Optional; whether Docker uses DCR is unverified |

awesome-remote-mcp-servers entry (description up to 120 characters; 🔐 is OAuth):

```
- [Firmkit](https://firmkit.cc) `https://firmkit.cc/mcp`
  [![Firmkit MCP connector](https://glama.ai/mcp/connectors/cc.firmkit/firmkit/badges/score.svg)](https://glama.ai/mcp/connectors/cc.firmkit/firmkit)
  🔐 - Start and run a company from your AI: hosted website and apps, domain, email, Stripe payments.
```

Each listing links to `https://firmkit.cc/mcp?ref=<store>` where the store allows a separate link (strategy: measure installs per store).

## Sources

Checked 6 Dec 2026: [Claude submission](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria), [Anthropic directory policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy), [Claude connector auth](https://claude.com/docs/connectors/building/authentication), [OpenAI plugin submission](https://developers.openai.com/plugins/deploy/submission), [OpenAI app review](https://developers.openai.com/plugins/deploy/app-review), [OpenAI plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines), [registry requirements](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/official-registry-requirements.md), [registry authentication](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx), [Glama FAQ](https://glama.ai/mcp/faq), [Gemini CLI releasing](https://geminicli.com/docs/extensions/releasing/), [Vercel Connect providers](https://vercel.com/docs/connect/providers), [Smithery](https://smithery.ai/future), [Docker MCP registry](https://github.com/docker/mcp-registry/blob/main/CONTRIBUTING.md).
