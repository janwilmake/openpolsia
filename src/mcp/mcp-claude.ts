// Claude connections: no new Bluesky account from here (Jan's decision, 19 Dec
// 2026). Bluesky is connected with an app password the founder makes there,
// which signs in as their account; the review of Claude's connector directory
// twice refused a connector that "acts on a platform through a personal
// session". Until Bluesky's own sign-in (OAuth) is built, a Claude connection
// opens no page that asks for it: connectSocial, the social link, a
// colleague's invite, the panel, and, when the person's connection used last
// is Claude's, the setup page (connect-setup.ts) and the icons of their own
// accounts (account-socials.ts: the dashboard, the step after an invite). An account connected before
// keeps working: posts, inbox, disconnect. Links made before keep their
// networks until they expire. Telegram's bot token and Discord's webhook are
// not a person's session: they stay. ChatGPT's own rules: mcp-chatgpt.ts.
import { chatGptNetworks, type ClientHints } from "./mcp-chatgpt";
import { CLAUDE_APP_IDS } from "./client-ids";
import type { Edition } from "./editions";
import type { Grant } from "./mcp-oauth";
import type { Env } from "../platform/types";

const APP_PASSWORD_NETWORKS = ["bluesky"];

/** Is this connection Claude's (its apps, Claude Code)? By its proven client,
 *  or the name it gives itself, in the grant or in the request (a token made
 *  on the dashboard has a label of the founder's): this only takes something
 *  away, so a client that wrongly claims to be Claude only loses it. */
export const isClaudeClient = (grant: Pick<Grant, "client_id" | "client_name">, hints: ClientHints = {}): boolean =>
  (CLAUDE_APP_IDS as readonly string[]).includes(grant.client_id) ||
  /^https:\/\/claude\.(ai|com)\//.test(grant.client_id || "") ||
  [grant.client_name, hints.clientInfoName, hints.userAgent].some((n) => typeof n === "string" && /^claude\b/i.test(n.trim()));

/** Somebody's own connection used last: pages of ours outside a chat go by it
 *  (connect-setup.ts makes its link with it, account-socials.ts) */
export async function lastGrant(env: Pick<Env, "DB">, userId: string): Promise<{ id: string; claude: boolean } | null> {
  const row = await env.DB.prepare(
    `SELECT id, client_id, client_name FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL AND client_id <> 'agent-trial' ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 1`
  )
    .bind(userId)
    .first<{ id: string; client_id: string; client_name: string }>()
    .catch(() => null);
  return row ? { id: row.id, claude: isClaudeClient(row) } : null;
}

/** Which of these networks a Claude connection may open a page for */
export const claudeNetworks = <T extends string>(networks: readonly T[]): T[] => networks.filter((n) => !APP_PASSWORD_NETWORKS.includes(n));

/** The same for any connection, by what it is (ToolContext.mcp, McpAppCall) */
export const networksFor = <T extends string>(c: { chatgpt?: boolean; claude?: boolean }, networks: readonly T[]): T[] =>
  c.chatgpt ? chatGptNetworks(networks) : c.claude ? claudeNetworks(networks) : [...networks];

/** connectSocial's link for such a network; inbox alone asks for no password */
export const claudeHides = (tool: string, args: Record<string, unknown> = {}): boolean =>
  tool === "connectSocial" && typeof args.network === "string" && APP_PASSWORD_NETWORKS.includes(args.network.trim()) && (args.inbox === undefined || args.inbox === null);

export const claudeRefusal = (origin: string): string =>
  `Bluesky can't be connected, or connected again, from Claude for now: it takes an app password. Never ask for one in this chat. A connection that works keeps working. The founder can connect it with another AI app connected to their account (not ChatGPT): ${origin}/agents. Until then a post card gives them a link that opens Bluesky with the text filled in.`;

/** connectSocial's texts without it (disconnect and inbox still take the network) */
const NOT_HERE: [string, string][] = [
  ["(LinkedIn, X, Bluesky, TikTok,", "(LinkedIn, X, TikTok,"],
  ["or for Bluesky, Telegram and Discord an app password, bot token or webhook made there", "or for Telegram and Discord a bot token or webhook made there"]
];
export function forClaude<T extends { name: string; description?: string; inputSchema?: any }>(tool: T): T {
  if (tool.name !== "connectSocial") return tool;
  const networks = tool.inputSchema?.properties?.networks;
  return {
    ...tool,
    description: NOT_HERE.reduce((d, [from, to]) => d.replace(from, to), tool.description ?? ""),
    ...(networks?.description
      ? { inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, networks: { ...networks, description: networks.description.replace("threads, bluesky, gbp", "threads, gbp"), ...(networks.items?.enum ? { items: { ...networks.items, enum: claudeNetworks(networks.items.enum as string[]) } } : {}) } } } }
      : {})
  };
}

export const CLAUDE_EDITION: Edition = { id: "claude", hiddenTools: [], hides: claudeHides, refusal: claudeRefusal, forTool: forClaude };
