# Distribution plan: Firmkit

6 December 2026. What we learned from Postiz (`company-mcp-strategy.md`) turned into actions, with Jan's decisions. One line everywhere: **"The company MCP: your AI starts and runs a company with you."**

## Done (6 Dec)

- Official MCP Registry (`cc.firmkit/firmkit`), Glama (claimed), public plugin repo `firmkit-ai/firmkit-agent`.
- Submitted, in review: Claude directory (connector and plugin), Grok + Grok Bot + Cursor, Vercel Connect, Composio, mcp.so, mcpservers.org, mcp.directory, MCP Pub, MCP Server Hub, MCP Server Spot, AIBase, e2b list.
- PRs or issues: Docker MCP Catalog, Cline, Raycast, GitHub MCP registry, ToolSDK, Kilo, punkpeye remote list and about 15 awesome lists.
- `?ref=<store>` on every listing URL: each connection records where it came from.
- X: @firmkit_ai launch post, quoted by @janwilmake.

## Now

1. **Pages per AI client**: `/claude`, `/claude-code`, `/chatgpt`, `/cursor`, `/codex`, `/gemini`, `/vscode`, plus an index. How to add it, the first prompt, what works there. People search "<product> for <client>"; Postiz has 22 of these.
2. **Comparison pages**: `/alternatives/polsia`, `/alternatives/lovable`, `/alternatives/base44` (`/vs/polsia` redirects there), `/vs/diy` (stitching hosting, domain, email, Stripe and analytics by hand). Fair and sourced; LLMs cite these.
3. **Skills listings**: the six skills on skills.sh, ClawHub and the skills directories (`npx skills add firmkit-ai/firmkit-agent`). No CLI of our own (decided 6 Dec).
4. **Second ring of stores, earlier than planned**: Gemini, Manus, Perplexity, Meta Muse, Kimi, Rakazo, n8n, Make, Zapier, Continue, Goose, Zed, Windsurf and others with a real submission path.
5. **ChatGPT**: Jan's ID check, a reviewer login, the demo video; then submit (Stripe and billing tools are already hidden for ChatGPT).

## Measure (monthly, first Monday)

- **Installs per store**: connections by `ref` (query in PR #147):
  `SELECT COALESCE(ref,'(none)') store, COUNT(*) connections, COUNT(DISTINCT user_id) users FROM mcp_grant GROUP BY 1 ORDER BY 2 DESC;`
- **Rank**: mcptop.com, and the position in each store that shows one.
- **LLM visibility**: automatic. `.github/workflows/ai-recommend.yml` asks Claude, OpenAI and Perplexity (all with web search) 18 founder questions (start a business, website + payments, email on your own domain, social posting from AI, MCP for founders; English, Dutch, Portuguese) 3 times each, and opens a PR with `research/ai-recommend/<date>.md`: the share of answers naming Firmkit per provider, intent and language, the competitors named, our pages cited, and the trend (`research/ai-recommend/README.md`). Script: `scripts/ai-recommend-check.ts`.
- Push the stores that bring installs; drop effort on the ones that don't.

## After a bunch more tools are added

Planned, not now (decided 6 Dec):

- **Demo companies**: 2 to 5 public example companies built live with Firmkit (newsletter, waitlist SaaS, paid booking, digital download, local service), each with a real site to link from listings.
- **Short videos**: "an idea to a live site in a few minutes".
- **Launch**: Show HN ("Open-source MCP that lets Claude start and run a company"), r/ClaudeAI, r/mcp, r/SideProject, r/indiehackers, dev.to; Product Hunt once the Claude directory listing is live.
- **Build in public** on @janwilmake: what was added, what founders built.

## Later

- MCP Market ($69 remote listing), awesome-claude-code (form opens 20 Dec).
- firmkit.ai as the website once bought; `firmkit.cc/mcp` stays the MCP address.
