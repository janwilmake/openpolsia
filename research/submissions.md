# Submissions: the MCP Registry, Claude's directory, ChatGPT

6 December 2026. Ready-to-paste answers for three stores, checked against their current docs today. **Nothing here has been submitted or published: Jan does that himself.** The listing texts build on `store-kit.md` (The listing). Store order and reasons are in `company-mcp-strategy.md`.

Everything below assumes Firmkit at `https://firmkit.cc/mcp`. On 6 Dec `firmkit.cc` doesn't resolve yet, so every step here waits for #139 (firmkit-brand) to be merged and deployed.

## Not met yet

| # | What | Blocks | Where it gets fixed |
|---|---|---|---|
| 1 | `firmkit.cc` doesn't resolve (checked 6 Dec). The registry wants the remote "publicly accessible", and both directories connect to it | All three | #139, then deploy |
| 2 | ~~`stripeRequest` is one tool for safe and unsafe methods.~~ **Done in #141 (merged):** Claude: "A single tool that accepts both safe HTTP methods … and unsafe methods … is rejected" | Claude | `stripeRead` (read-only) and `stripeWrite` (POST or DELETE, destructive) replace it; both name and link the Stripe API |
| 3 | `generateImage`, **reframed in #141 (merged)**. Claude doesn't accept connectors that "generate images, video, or audio through AI models"; design tools for "diagrams, charts, or UI mockups" are allowed, and the Compliance step has an "AI media generation" acknowledgement | Claude | Now titled "Generate Design Asset", for design assets for the company's site and apps only. Still a review risk: a reviewer may read it as image generation. Leaving it out of the listed server is the safe choice |
| 4 | Docs page | Claude ("Public documentation: required by your publish date"), ChatGPT (support) | This PR: `/docs`. Live after deploy, at `https://firmkit.cc/docs` once #139 is live |
| 5 | PNG icons. Only `/favicon.svg` exists today | Registry (works with the SVG, PNG is better), Claude (icon upload), ChatGPT (logo) | Another PR adds `/logo-512.png` and `/logo-1024.png`. Its branch wasn't found on 6 Dec, so these names are assumed. Check them before publishing |
| 6 | Tool texts that still say "the dashboard" or "the company AI" (store-kit Fix first 6 lists them; a dozen or so lines in `src/tools/`, `mcp-account.ts` and others). Both directories want descriptions to match what the tool does | Claude, ChatGPT | Text fixes, not started |
| 7 | MCP App screenshots: 3 to 5 PNG, at least 1000 px wide, cropped to the view, no prompt in the image | Claude | To make from a demo company (store-kit, Screenshots) |
| 8 | "Test & launch": Jan confirms he has run every tool as a custom connector on `https://firmkit.cc/mcp` | Claude | After 1 |
| 9 | A reviewer account with sample data. Sign-in is Google only. Claude asks for one only in a Verified review (by email); ChatGPT needs email and password "without MFA, email/SMS codes, magic links" | ChatGPT now, Claude later | Jan provides a reviewer account on a demo company. ChatGPT also needs a password sign-in, which we don't have |
| 10 | Money: Claude doesn't accept connectors that "transfer money"; ChatGPT prohibits "money transfers". Live refunds and charges go through `stripeWrite`, held for the founder's click (#135). That should count as a human-in-the-loop safeguard, but it is a judgement call by the reviewer | Claude (risk), ChatGPT | Answer honestly in Compliance; see the Claude section |
| 11 | ChatGPT: "generic executors" are prohibited. `stripeRead` and `stripeWrite` take any Stripe path, so they still are one | ChatGPT | Named Stripe operations (createPrice, createCheckoutLink, refundPayment, …). Later |
| 12 | ChatGPT: plugins "can't show plans, start subscriptions, or link to checkout or upgrade flows". `billing` makes a Checkout or billing-portal link for our own subscription | ChatGPT | Leave it out for ChatGPT clients, or answer with a link to the pricing page. Later |
| 13 | ChatGPT: the domain challenge at `/.well-known/openai-apps-challenge`, an `outputSchema` on `overview` and `pendingApprovals` (they return `structuredContent`), an iframe justification, a demo video, a plugin ZIP | ChatGPT | Code and assets. Later |
| 14 | Cloudflare must not challenge Anthropic's egress (`160.79.104.0/21`) or OpenAI's on `/mcp` and the OAuth endpoints | Claude, ChatGPT | Check the WAF and bot settings on `firmkit.cc` after 1 |

Claude is ready to submit after 1, 4 to 8 and 14 (2 is done; 3 is a judgement). ChatGPT needs 9 and 11 to 13 too, so it comes later.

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
> - Take payments with Stripe: checkouts, prices and subscriptions in your apps. Live Stripe changes run only after you confirm them in your browser.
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
1. `overview`: "Show me my company at a glance"
2. `pendingApprovals` with an email reply card: "What needs my approval?"
3. `pendingApprovals` with a payment rule card: "Which payment requests are waiting for me?"
4. Optional: `overview` with revenue and an own domain: "How is my shop doing this month?"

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

- Company name: W (sole proprietorship, Groningen, the Netherlands; KvK 64843769), trading as Firmkit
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
| Financial transactions | Live Stripe writes wait for the founder's click on a one-use confirm link, signed in, in the browser; the model can't approve it (#135). Live refunds capped at 3 a day and about €500 a day per currency. Test mode runs at once. Risk: Not met yet 10 |
| AI media generation | `generateImage` ("Generate Design Asset") makes design assets for the company's own site and apps only. Risk: Not met yet 3 |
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
| Files and repos | documents, uploads, download links, design assets; Git repos with history and restore |
| Email | read, send, draft replies; email on your own domain |
| Domains | connect, check, put apps on subdomains, remove |
| Stripe | read and write the company's Stripe account (live writes wait for the founder's confirm link); status, events, test events, live set-up, branding, app payment rules |
| Approvals | cards waiting for the founder (MCP App), decide, add |
| Analytics | website analytics, company overview (MCP App) |
| Secrets and trash | secrets by one-time link; 7-day trash with restore |
| Routines | start Claude routines on company events |

## 3. ChatGPT apps (now "plugins")

Later: it needs named Stripe operations (Not met yet 11), no subscription links (12), a password reviewer account (9) and the items in 13. Sources: [submission guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines), [submission form](https://developers.openai.com/plugins/deploy/submission).

The flow now: verify the publisher's identity (W, business verification) in the OpenAI Platform organization settings; upload a plugin ZIP that includes the MCP server; the portal connects to the server, runs the domain challenge and scans the tools; then the listing, the review details and the policy attestations. One review at a time; feedback by email; publish by hand after approval.

| Field | Limit | Ours |
|---|---|---|
| displayName | 30 | Firmkit (no "MCP" or "Plugin" in the name) |
| shortDescription | 30 | Start and run a company |
| longDescription | 4,000 | The Claude description above, with "Claude" made "ChatGPT" and **without the pricing paragraph**: no pricing, trial or promotion language |
| developerName | 80 | W (from the verified identity) |
| category | 1 | Productivity |
| websiteURL | | https://firmkit.cc |
| supportURL | | https://firmkit.cc/docs#support (support@firmkit.cc on that page) |
| privacyPolicyURL | | https://firmkit.cc/privacy |
| termsOfServiceURL | | https://firmkit.cc/terms |
| defaultPrompt | 3 × 128 | Prompts 1 to 3 from the Claude section |
| logo | square, ≥48 px | `logo-512.png` |
| Authentication | | OAuth, registration `cimd` (the portal offers provided, dcr, cimd). CIMD avoids our DCR cap of 20 registrations a day per IP (store-kit Fix first 10) |
| Domain verification | | The token as plain text at `https://firmkit.cc/.well-known/openai-apps-challenge` (code to add) |
| Reviewer credentials | | Email and password for a demo company with sample data, no MFA, no magic links. We have Google sign-in only (Not met yet 9) |
| Test cases | 5 positive, 3 negative | store-kit, ChatGPT test cases |
| demo_recording_url | required | A recording of the 5 positive cases |
| Iframes | | Justify the two views (`overview`, `pendingApprovals`): our own UI on our own domain |
| commerce | | `review.commerce`: false, once `billing` is out of the ChatGPT tool list |

Also required by the guidelines: `readOnlyHint`, `destructiveHint` and `openWorldHint` set explicitly on every tool (done), unique descriptions that match behaviour (Not met yet 6), and no "unofficial connector or pass-through layer": named Stripe operations answer that too.
