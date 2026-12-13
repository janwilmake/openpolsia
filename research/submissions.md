# Submissions: the MCP Registry, Claude's directory, ChatGPT

6 December 2026. Ready-to-paste answers for three stores, checked against their current docs today. **Nothing here has been submitted or published: Jan does that himself.** The listing texts build on `store-kit.md` (The listing). Store order and reasons are in `company-mcp-strategy.md`.

Everything below assumes Firmkit at `https://firmkit.cc/mcp`. On 6 Dec `firmkit.cc` doesn't resolve yet, so every step here waits for #139 (firmkit-brand) to be merged and deployed.

## Not met yet

| # | What | Blocks | Where it gets fixed |
|---|---|---|---|
| 1 | `firmkit.cc` doesn't resolve (checked 6 Dec). The registry wants the remote "publicly accessible", and both directories connect to it | All three | #139, then deploy |
| 2 | ~~`stripeRequest` is one tool for safe and unsafe methods.~~ **Done in #141 (merged):** Claude: "A single tool that accepts both safe HTTP methods … and unsafe methods … is rejected" | Claude | `stripeRead` (read-only) and `stripeWrite` (POST or DELETE, destructive) replace it; both name and link the Stripe API |
| 3 | `generateImage`, **reframed in #141 (merged)**. Claude doesn't accept connectors that "generate images, video, or audio through AI models"; design tools for "diagrams, charts, or UI mockups" are allowed, and the Compliance step has an "AI media generation" acknowledgement | Claude | **Removed** (6 Dec, #148): `generateImage` is out of tools/list on both brands; a call from a cached tool list answers that images are uploaded with `uploadFiles` or `uploadLink` |
| 4 | Docs page | Claude ("Public documentation: required by your publish date"), ChatGPT (support) | This PR: `/docs`. Live after deploy, at `https://firmkit.cc/docs` once #139 is live |
| 5 | PNG icons. Only `/favicon.svg` exists today | Registry (works with the SVG, PNG is better), Claude (icon upload), ChatGPT (logo) | Another PR adds `/logo-512.png` and `/logo-1024.png`. Its branch wasn't found on 6 Dec, so these names are assumed. Check them before publishing |
| 6 | Tool texts that still say "the dashboard" or "the company AI" (store-kit Fix first 6 lists them; a dozen or so lines in `src/tools/`, `mcp-account.ts` and others). Both directories want descriptions to match what the tool does | Claude, ChatGPT | Text fixes, not started |
| 7 | MCP App screenshots: 3 to 5 PNG, at least 1000 px wide, cropped to the view, no prompt in the image | Claude | To make from a demo company (store-kit, Screenshots) |
| 8 | "Test & launch": Jan confirms he has run every tool as a custom connector on `https://firmkit.cc/mcp` | Claude | After 1 |
| 9 | A reviewer account with sample data. Sign-in is Google only. Claude asks for one only in a Verified review (by email); ChatGPT needs a login and password that work "without MFA approval, email or SMS codes, magic links" | ChatGPT now, Claude later | Jan: a demo company with sample data. For ChatGPT either a dedicated Google account (no code; Google may ask a new device to verify) or a reviewer password login (design in the `chatgpt-submission` PR) |
| 10 | Money: Claude doesn't accept connectors that "transfer money"; ChatGPT prohibits "money transfers". Live refunds and charges go through `stripeWrite`, held for the founder's click (#135), or, with their own switch "Confirm in the chat" on (off by default, 13 Dec 2026), for their yes in the chat through `confirmAction`. That should count as a human-in-the-loop safeguard, but it is a judgement call by the reviewer | Claude (risk), ChatGPT | Claude: answer honestly in Compliance; see the Claude section. ChatGPT: **done**, a ChatGPT connection has no `stripeWrite`, `confirmAction` or `team invites` (`src/mcp/mcp-chatgpt.ts`), whatever the switch says |
| 11 | ChatGPT: "Do not use discovery, operation selection, or schema fetching with a generic executor" and no "pass-through intermediary layers". `stripeRead` and `stripeWrite` take any Stripe path | ChatGPT | **Done for ChatGPT only** (Jan, 6 Dec: for now): a ChatGPT connection doesn't get `stripeRead` and `stripeWrite` (`src/mcp-chatgpt.ts`); other clients keep them |
| 12 | ChatGPT: plugins "must not display subscription plans, initiate new subscriptions, or promote upgrades" and may not "link directly to a checkout". `billing subscribe` makes a Stripe Checkout link for our own plan, and plan-limit answers point to it | ChatGPT | **Done for ChatGPT only**: a ChatGPT connection doesn't get `billing`; its instructions and plan-limit answers point to `https://<brand>/pricing`, no checkout link (`src/mcp-chatgpt.ts`) |
| 13 | ChatGPT: the domain challenge, UI domain metadata, the plugin ZIP, an `outputSchema` on `companyOverview` and `listApprovals` | ChatGPT | **Done** (outputSchema in #146; the rest in `chatgpt-submission`): `/.well-known/openai-apps-challenge` serves the `OPENAI_APPS_CHALLENGE` secret, the views carry `openai/widgetDomain`, the package is `store/chatgpt/`. Still open: the demo video |
| 14 | Cloudflare must not challenge Anthropic's egress (`160.79.104.0/21`) or OpenAI's on `/mcp` and the OAuth endpoints | Claude, ChatGPT | Check the WAF and bot settings on `firmkit.cc` after 1 |

Claude is ready to submit after 1, 4 to 8 and 14 (2 is done; 3 is a judgement). ChatGPT: the checklist in section 3 (6 Dec).

## 1. Official MCP Registry

Current docs: [quickstart](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx), [authentication](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx), [remote servers](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/remote-servers.mdx). The old path `docs/guides/publishing` no longer exists.

The namespace `cc.firmkit/*` is proven by a TXT record on `firmkit.cc`. No review. Once a version is published it can't change: bump `version` to publish again.

### Steps (Jan, after `https://firmkit.cc/mcp` answers)

macOS's own `openssl` (LibreSSL) can't make Ed25519 keys: use Homebrew's OpenSSL 3.

```bash
brew install mcp-publisher openssl@3
OSSL=/opt/homebrew/opt/openssl@3/bin/openssl   # /usr/local/opt/openssl@3/bin/openssl on Intel

# 1. The key pair (keep it out of the repo)
cd ~ && $OSSL genpkey -algorithm Ed25519 -out firmkit-registry-key.pem

# 2. The TXT record
PUBLIC_KEY="$($OSSL pkey -in firmkit-registry-key.pem -pubout -outform DER | tail -c 32 | base64)"
echo "firmkit.cc. IN TXT \"v=MCPv1; k=ed25519; p=${PUBLIC_KEY}\""
```

3. In Cloudflare, zone `firmkit.cc`, DNS: add a record of type TXT, name `@` (the apex), content `v=MCPv1; k=ed25519; p=<PUBLIC_KEY>` (without the outer quotes). Not under `_mcp-auth` or any other subdomain: the registry looks only at the apex, and a record elsewhere fails with a generic signature error. Wait a few minutes, then check:

```bash
dig TXT firmkit.cc +short
```

4. Put `firmkit-registry-key.pem` in 1Password. Every later publish needs it. Never commit it.

5. Write the `server.json` below to a scratch folder, then log in and publish from there. The login takes the private key as hex, not PEM; the environment variable keeps it out of the shell history (`--private-key <hex>` or `--private-key-file key.hex` work too and override the variable):

```bash
MCP_PRIVATE_KEY="$($OSSL pkey -in ~/firmkit-registry-key.pem -noout -text | sed -n '/priv:/,/pub:/p' | sed '1d;$d' | tr -d ' :\n')" \
  mcp-publisher login dns --domain firmkit.cc
mcp-publisher validate
mcp-publisher publish
curl -s "https://registry.modelcontextprotocol.io/v0.1/servers?search=cc.firmkit/firmkit"
```

6. Delete `~/firmkit-registry-key.pem` from disk (it's in 1Password).

### server.json for Firmkit

The root `server.json` already has the Firmkit name and URLs; this one adds the PNG icons. Copy it over the root file once the logo PR is merged and the PNGs answer at these addresses (the names `logo-512.png` and `logo-1024.png` are assumed, see Not met yet 5). The SVG stays as the scalable one.

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "cc.firmkit/firmkit",
  "title": "Firmkit",
  "description": "Start and run a company from your AI: website, apps, own domain, email, Stripe payments, analytics.",
  "version": "1.0.0",
  "websiteUrl": "https://firmkit.cc",
  "repository": { "url": "https://github.com/janwilmake/openpolsia", "source": "github" },
  "icons": [
    { "src": "https://firmkit.cc/logo-512.png", "mimeType": "image/png", "sizes": ["512x512"] },
    { "src": "https://firmkit.cc/logo-1024.png", "mimeType": "image/png", "sizes": ["1024x1024"] },
    { "src": "https://firmkit.cc/favicon.svg", "mimeType": "image/svg+xml", "sizes": ["any"] }
  ],
  "remotes": [{ "type": "streamable-http", "url": "https://firmkit.cc/mcp" }]
}
```

Limits checked against the 2025-12-11 schema: `description` 99 characters (registry limit 100), `title` up to 100, icon `src` HTTPS and up to 255 characters, `sizes` as `WxH` or `any`. When the repo moves to `firmkit-ai/firmkit`, change `repository.url` and bump `version`.

## 2. Claude's connector directory

Submit at [claude.ai/directory/manage](https://claude.ai/directory/manage): Submit new, MCP connector. Any paid Claude plan; on Team or Enterprise, an Owner. Sources: [submission](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria), [testing](https://claude.com/docs/connectors/building/testing), [directory policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy).

After submitting: an automatic scan, then listed as **Community** by default. **Verified** is Anthropic's choice, not something to apply for; then a reviewer emails for test access. Escalations: mcp-review@anthropic.com.

### 1. Connection

- Server URL: `https://firmkit.cc/mcp`
- Users connect to different URLs: **no** (one URL for everyone)

### 2. Tools

Synced from the server. 77 tools since #141, each with a `title` and all four hints (`src/mcp-tool-meta.ts`, checked in `scripts/mcp-test.ts`). Nothing should be flagged.

### 3. Listing

**Server name** (100): Firmkit

**One-liner** (200): Start and run a company from Claude: a website and apps hosted for you, your own domain, company email, Stripe payments, approvals and analytics.

**Description** (2,000; this is 1,304):

> Firmkit is the company MCP: Claude builds and runs a company with you, and Firmkit hosts all of it. No accounts to set up for hosting, email or payments.
>
> With Firmkit you can:
> - Build a website and apps (pages, sign-up forms, worker apps with a database and scheduled jobs). Each change goes to a preview first; you test it, then put it live. Roll back in one step.
> - Use your own domain (www.yourbusiness.com, with SSL), or start on a free subdomain.
> - Send and read the company's email, from the company's own address or your own domain. Draft replies to customers.
> - Take payments with Stripe: checkouts, prices and subscriptions in your apps. Live Stripe changes run only after you confirm them.
> - Approve what needs you: reply drafts, payment rules and other decisions wait as cards you approve, edit or reject.
> - See how it goes: visitors, sources, sign-ups, errors and revenue, and an overview of the whole company.
> - Keep the code in Git repos, files and documents in one place, with a 7-day trash for anything deleted.
>
> Free to start: a website, one static app and a company email address. The Company plan ($50 per company per month, 3-day trial) adds apps with code and a database, your own domain and payments.
>
> Sign in with Google. One connection reaches all your companies.

**Categories** (1 to 5): Productivity, Developer tools, Sales and marketing, Finance, Communication

**Documentation URL:** https://firmkit.cc/docs

**Privacy policy URL:** https://firmkit.cc/privacy

**Support contact:** support@firmkit.cc

**Icon:** `logo-512.png` (Not met yet 5)

**Slug** (permanent): `firmkit`

**Allowed link URIs** (optional): `https://firmkit.cc`. The views open links with `ui/open-link`: confirm links on firmkit.cc, and app addresses on `*.firmkit.cloud` and founders' own domains. Subdomains aren't implied and only origins we own may be listed, so app addresses keep the confirmation prompt.

**Screenshots** (MCP Apps, 3 to 5 PNG, ≥1000 px wide), each with its prompt:
1. `companyOverview`: "Show me my company at a glance"
2. `listApprovals` with an email reply card: "What needs my approval?"
3. `listApprovals` with a payment rule card: "Which payment requests are waiting for me?"
4. Optional: `companyOverview` with revenue and an own domain: "How is my shop doing this month?"

### 4. Use cases

**Primary use cases:**
1. Start a company from an idea: a landing page with a sign-up form, live on a subdomain or your own domain.
2. Build and run apps: deploy to a preview, test, put live, roll back; logs, database reads, scheduled jobs.
3. Take payments with Stripe: products, prices and checkouts in the company's own Stripe account, with live changes confirmed by the founder.
4. Handle customer email: read the inbox, draft replies, send from the company's address.
5. See how the company does: visitors, sign-ups, errors and revenue in one overview.

**Example prompts** (at least 3):
1. Start a company for my idea: meal-prep boxes in Utrecht. Build a landing page with a sign-up form and put it live.
2. Add a €29 checkout to my website with Stripe, test it in test mode, and tell me when it's ready.
3. How did my website do this week? Visitors, sign-ups, and customer email waiting for a reply.
4. Connect my domain tidecoffee.com to the website.
5. What needs my approval?

**What users need before they connect:** a Google account. Nothing else for the Free plan (a website, one static app, a company email address). Apps with code, an own domain and payments need the Company plan (US$50 per company per month, 3-day trial), which Claude can open a checkout link for. Live payments need Stripe's identity check, which Firmkit starts from the chat.

**Reads or writes:** both.

### 5. Company

- Company name: W (sole proprietorship, Groningen, the Netherlands; KvK 64843769), trading as Firmkit. From 15 January 2027: Wilmake B.V. (Herengracht 161, 1015 BJ Amsterdam, the Netherlands; KvK 42216559), trading as Firmkit
- Website: https://firmkit.cc
- Primary contact: Jan Wilmake, jan@wilmake.com

### 6. Authentication

- Authentication requirement: **Required** (every request to `/mcp` without a token gets 401 with `WWW-Authenticate`)
- Method: OAuth 2.1, authorization code with PKCE (S256). Claude uses our client ID metadata document support; dynamic client registration also works. Leave the OAuth client ID and secret empty: Anthropic doesn't need to hold a client.
- Details, if asked: metadata at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`; one scope, `full`; access tokens 1 hour, refresh tokens 30 days, rotated; RFC 8707 resource, RFC 9207 `iss`. Redirect `https://claude.ai/api/mcp/auth_callback` is accepted (any https redirect is). Sign-in: Google.

### 7. Data handling

- The API is **our own** (first party). Firmkit hosts the apps, files, repos, mail and analytics itself. Stripe calls go to the founder's own Stripe account, connected through Firmkit's Stripe Connect platform; email goes out through our mail provider.
- Personal health data: **no**.
- Sponsored content: **no**.
- What we keep (from `/privacy`): the account (Google name and email), company data the founder or Claude puts in, a log of tool calls with arguments masked (30 days). We don't read Claude's chat history, memory or files; tools get only their arguments.

### 8. Test & launch

Check the box only after running every tool on `https://firmkit.cc/mcp` as a custom connector (Not met yet 8). No credentials in the portal. If Anthropic picks the listing for Verified review, a reviewer emails for test access: **Jan will provide a reviewer account** on a demo company with sample data (apps, mail, cards, test-mode Stripe).

### 9. Compliance (7 acknowledgements, all required)

| Acknowledgement | Our position |
|---|---|
| Directory guidelines | Every tool has a title and hints, names under 64 characters, descriptions describe the tool. Known gap: Not met yet 6 |
| First-party API usage | Our own service; the MCP domain matches it (firmkit.cc) |
| Financial transactions | Live Stripe writes wait for the founder's click on a one-use confirm link, signed in, in the browser; the model can't approve it (#135). A founder can turn on "Confirm in the chat" (their Account page only, off by default): then the tool's answer gives what would happen and a one-use code (15 minutes, this user, connection and action), the AI asks, and after the founder's yes `confirmAction` (marked destructive) runs the same step with the same checks; an email each time. The client's own question before the call is there only while the founder keeps this tool on ask: with "Always allow", which our guide suggests for voice, their yes in the chat is the only confirmation, and nothing proves to us who said it. `team invites` (accepts nothing; not marked read-only, as it saves the codes it gives) lists what waits for them to accept. Live refunds capped at 3 a day and about €500 a day per currency. Test mode runs at once. Risk: Not met yet 10 |
| AI media generation | None: the server generates no images, video or audio (`generateImage` removed, #148) |
| Prompt injection | Outside text (email, app logs, database rows, downloaded documents) comes between untrusted markers. Descriptions don't send Claude to other servers |
| Conversation data collection | Only tool arguments; the call log masks them and keeps them 30 days |
| Public documentation | https://firmkit.cc/docs |

### 10. Review and submit

Look at the quality warnings the portal shows (very short answers), then submit.

### Tool summary (if a field asks)

| Area | What |
|---|---|
| Companies | list, switch, create, rename, delete (by the founder's click), billing links, connected apps |
| Apps | preview, test, put live, roll back, turn off, delete; logs, usage, database reads, scripts, scheduled jobs |
| Files and repos | documents, uploads, download links; Git repos with history and restore |
| Email | read, send, draft replies; email on your own domain |
| Domains | connect, check, put apps on subdomains, remove |
| Stripe | read and write the company's Stripe account (live writes wait for the founder's confirm link); status, events, test events, live set-up, branding, app payment rules |
| Approvals | cards waiting for the founder (MCP App), decide, add |
| Analytics | website analytics, company overview (MCP App) |
| Secrets and trash | secrets by one-time link (with "Confirm in the chat" on, also a value through `confirmAction`; not in ChatGPT); 7-day trash with restore |
| Routines | start Claude routines on company events |

## 3. ChatGPT apps (now "plugins")

Checked on 6 Dec 2026 against [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines), [submit plugins](https://developers.openai.com/plugins/deploy/submission), [review requirements](https://developers.openai.com/plugins/deploy/app-review), [package your plugin](https://developers.openai.com/plugins/build/plugins), [authentication](https://developers.openai.com/plugins/build/auth) and [ChatGPT UI](https://developers.openai.com/plugins/build/chatgpt-ui).

The flow: verify the publisher in the OpenAI Platform organization settings; at [platform.openai.com/plugins](https://platform.openai.com/plugins), **Upload new or existing plugin**, pick the verified developer identity, upload the ZIP; under **MCPs**, **Connect**: the domain challenge, OAuth sign-in, the tool scan; then **Review details** (reviewer credentials), **Submit for review** with the policy attestations. One review at a time per plugin. A rejection comes by email with the reason; fix and submit a corrected ZIP (or reply to appeal). After approval Jan presses **Publish**. The MCP server is rescanned daily after that: tool changes need no new ZIP.

### What a ChatGPT connection doesn't get

"Confirm in the chat" (13 Dec 2026): no `confirmAction`, `team invites` or codes either; its links work as before.

Jan's decision (6 Dec 2026, for now; maybe back later in another way): a ChatGPT connection doesn't get `stripeRead`, `stripeWrite` and `billing` (nor the old `stripeRequest`). `tools/list` leaves them out; a call answers "Not available in ChatGPT: manage payments and billing at https://<brand> (plans: https://<brand>/pricing)." The instructions name none of them, and every plan-limit answer (`createCompany` on a full plan, `activateCompany`, `switchCompany`, `listCompanies` on the free plan, `setupDomain` and `setupEmail domain` without the Company plan) points to `https://<brand>/pricing` instead of a billing link. Every other client (Claude, Cursor, ...) is unchanged; both brands have the same tools.

Which connection is ChatGPT's (`isChatGptClient`, `src/mcp-chatgpt.ts`): the grant's OAuth client is ChatGPT's CIMD client `https://chatgpt.com/oauth/client.json` (the reliable signal), or a client registered by DCR under the name "ChatGPT" (connections made before CIMD worked here). Fallbacks from the request: `clientInfo.name` "openai-mcp" (initialize, or every request on 2026-07-28) and the User-Agent `openai-mcp/<version>` (reported by developers; OpenAI documents neither). Hiding only takes tools away, so a client that claims to be ChatGPT only loses them.

### Checklist

| Requirement | Firmkit today | Smallest fix | Who |
|---|---|---|---|
| Publisher verified (as the business Wilmake B.V., once it runs Firmkit: 15 Jan 2027) | Not done | Organization settings, General | **Jan** |
| Org owner or Apps Management Write; a project **without EU data residency** | Unknown | Check the project's residency | **Jan** |
| Public HTTPS MCP endpoint | Met: `https://firmkit.cc/mcp` answers 401 with `WWW-Authenticate` | | |
| OAuth discovery, PKCE, RFC 9207 `iss` (gives the stable redirect `https://chatgpt.com/connector_platform_oauth_redirect`) | Met | | |
| CIMD client `https://chatgpt.com/oauth/client.json` | **Was refused**: its document prefers `private_key_jwt`; we took `none` only. Fixed in `chatgpt-submission` (accepts a document that lists `none`) | Deploy | |
| Domain challenge: the exact token as plain text at `https://firmkit.cc/.well-known/openai-apps-challenge` | Code in `chatgpt-submission`; the token comes from the portal | After deploy: `npx wrangler secret put OPENAI_APPS_CHALLENGE --env prod` with the token, then **Verify Domain** | **Jan** |
| Plugin ZIP: `plugin.json` and `mcp.json` at the root, logo square ≥48 px | `store/chatgpt/` (build below) | | |
| Listing: name and subtitle ≤30, description ≤4,000 without pricing, trials or promotions; category; 4 HTTPS URLs (website, support, privacy, terms); ≤3 prompts ≤128 | Met in `store/chatgpt/plugin.json` | | |
| All three hints explicit on every tool (justifications no longer needed) | Met (`mcp-tool-meta.ts`) | | |
| UI: CSP declared; domain metadata "still required when submitting a plugin with UI" | CSP met. Domain: `openai/widgetDomain` (the brand's host) in `chatgpt-submission`; not `ui.domain`, which Claude reads as its own sandbox | | |
| `outputSchema` for tools with `structuredContent` | Met (#146) | | |
| Iframe justification | Only for external frame domains; we embed none. If asked: the views are our own self-contained HTML, no outside requests (the upload view posts to firmkit.cc) | Paste if asked | **Jan** |
| 5 positive and 3 negative test cases, release notes | In `plugin.json` (imported read-only; edit the file and upload again to change them) | Run each with the reviewer account first | **Jan** |
| Demo video URL | Not made | Record the 5 positive cases in ChatGPT (unlisted YouTube or Loom) | **Jan** |
| Reviewer login and password, no MFA, email/SMS codes or magic links; sample data | **Not met**: Google sign-in only | A demo company, plus a dedicated Google account (no code) or a reviewer password login (PR design) | **Jan** |
| No generic executors, no pass-through layers | Met for ChatGPT connections: no `stripeRead`/`stripeWrite` (above). The Stripe tools it keeps are named ones (`stripeStatus`, `appLogs webhooks`, `setupPayments`, `stripeTestEvent`, `setupPayments branding`, `decideApproval stopAllowing`) | | |
| No plans, subscriptions, upgrade or checkout links | Met for ChatGPT connections: no `billing`; plan-limit answers name the pricing page only. Left: the `launch` skill (a `skill://` resource ChatGPT may read) still walks through `stripeWrite` for payment links | A ChatGPT variant of the skill, if review flags it | Decision |
| No money transfers | Met for ChatGPT connections: no `stripeWrite`. Apps' Stripe calls (the proxy) refuse transfers, payouts, top-ups and money-routing parameters for every client; an app's money-moving live writes wait for the founder's approval (a card the founder confirms in the browser; `decideApproval` and `decideApproval stopAllowing` only give confirm links). `confirmAction` (the founder's switch, 13 Dec 2026) is never in a ChatGPT connection's list, its answers carry no code, and a call is refused: OpenAI allows no transfers, credits or keys and passwords through an app, whatever the user sets | | |
| Results without unneeded internal ids or personal data | Risk: results carry company, card and app ids (needed for later calls) and the founder's own app logs | Answer in review if flagged | |
| Tools that only work elsewhere | Risk: `setRoutineTrigger` and three more start Claude routines; `uploadLink` needs a shell | Mention in the description's limits (done for the shell) | |
| OpenAI's egress not challenged by Cloudflare on `/mcp`, `/oauth/*`, `/.well-known/*` | Unclear | Check WAF and bot settings on `firmkit.cc` | **Jan** |

### Build the ZIP

```bash
D=$(mktemp -d) && mkdir -p $D/assets \
  && cp store/chatgpt/plugin.json store/chatgpt/mcp.json $D/ \
  && cp public/logo-512.png $D/assets/logo.png \
  && (cd $D && zip -qr ~/Desktop/firmkit-chatgpt.zip .)
```

The review needs the demo video: add its URL as `review.demo_recording_url` in `plugin.json`, or type it in **Review details** if the portal lets you. `mcp.json` puts the OAuth settings (CIMD) under the server's `extensions["com.openai"]`, as OpenAI's docs show; the generic agent-plugins schema doesn't list that key. If the upload refuses it, remove the `extensions` block: ChatGPT picks CIMD by itself when the server advertises it.

### Review details (typed in the portal, never in the ZIP)

- Login URL: `https://firmkit.cc/mcp` (ChatGPT starts the sign-in)
- The reviewer account and its password, and the demo company's name
- Iframes: none external (see the checklist)
