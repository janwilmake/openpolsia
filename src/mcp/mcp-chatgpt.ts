// ChatGPT connections (Jan's decision, December 2026: for now, maybe back
// later in another way): ChatGPT's plugin review takes no generic Stripe
// pass-through, no money moved by the model and no plans, subscriptions,
// upgrade or checkout links, sells no digital goods and collects no keys or
// passwords (its guidelines 5.1 and 4.2b; Jan, 18 Dec 2026) (Firmkit company files: research/submissions.md, section 3). So a
// ChatGPT connection doesn't get stripeRead, stripeWrite, billing (or the old
// stripeRequest), nor the usage wallet's tools (wallet, topUpLink,
// setWalletCap, autoRecharge: wallet-tools.ts), nor what chatGptHides names
// (adding keys; buying domains, phone numbers and ads): tools/list leaves them out, a call gets chatGptRefusal,
// and the instructions and the plan-limit answers point to the brand's
// pricing page instead of a billing link. Every other client (Claude,
// Cursor, Codex, ...) is unchanged, and both brands have the same tools.
//
// Which connection is ChatGPT's: isChatGptClient, the one rule. Hiding only
// takes tools away, so a client that wrongly claims to be ChatGPT only loses
// them. The Allow page's shorter text does depend on who it is:
// allowPageIsChatGpt, which a name in a document the client hosts can't pass.
import { pricingUrl } from "../platform/billing-urls";
import { ADS_CAMPAIGN_ACTION } from "../capabilities/ads/ads-const";
import type { Edition } from "./editions";
import { CODEX_CLIENT_ID, type Grant } from "./grants";

/** ChatGPT's OAuth client: its client ID metadata document (CIMD). The
 *  document is fetched and must name itself (mcp-oauth.ts fetchCimd), so a
 *  grant with this client_id is ChatGPT's. store/chatgpt/mcp.json uses it. */
export const CHATGPT_CLIENT_ID = "https://chatgpt.com/oauth/client.json";

/** The tools a ChatGPT connection doesn't have (stripeRequest: the old name
 *  of stripeRead and stripeWrite, still answered for cached tool lists; the
 *  wallet's money tools as billing; confirmAction moves money and takes a
 *  secret's value: its links stay, whatever the founder's switch says).
 *  Listed names (tool-surface.ts) whose every action is one of these:
 *  walletSettings; wallet is both. A listed tool with some of them only
 *  (team invites) is listed without those actions. */
export const CHATGPT_HIDDEN_TOOLS = ["stripeRead", "stripeWrite", "billing", "stripeRequest", "wallet", "walletSettings", "topUpLink", "setWalletCap", "autoRecharge", "confirmAction", "listInvites",
  // A key or password the founder pastes, also on our own page (OpenAI's
  // plugin guidelines 4.2b)
  "uploadSecretLink",
  // A page that shows a token for the whole account
  "connectionToken",
  // Digital goods and services sold, and credit for them (5.1): ads
  "adCampaign",
  // One tool for any request to an app: OpenAI wants each operation as its
  // own tool (its scan, 18 Dec 2026)
  "callApp", "useAppAsFounder", "useApp",
  // One tool for any command, too, and its limit link is about our wallet
  "computer",
  // ... and one for any of 200 reads
  "research",
  // Moving from another host asks for that host's token, which can't be added
  // here (a file import needs none, but is one of the same tool's ways)
  "importAppData"];

const APP_TOOLS = ["callApp", "useAppAsFounder", "useApp", "importAppData"];

/** The networks whose account is connected with a pasted password, token or
 *  webhook address (social-connect.ts); the others sign in there. */
const PASTED_KEY_NETWORKS = ["bluesky", "telegram", "discord"];
/** Which of these networks a ChatGPT connection may open a page for: the
 *  social link, a colleague's invite and the panel (social-link.ts,
 *  social-team.ts, social-app.ts) leave the others out. */
export const chatGptNetworks = <T extends string>(networks: readonly T[]): T[] => networks.filter((n) => !PASTED_KEY_NETWORKS.includes(n));

const is = (v: unknown, ...of: string[]) => typeof v === "string" && of.includes(v.trim());

/** May a ChatGPT connection not make this call? By the tool that does the
 *  work and its arguments (tool-surface.ts): a tool it has none of
 *  (CHATGPT_HIDDEN_TOOLS), or one action of a tool it keeps. Buying a domain,
 *  a phone number or ads is selling digital goods (5.1); their listed tools
 *  (buyDomain, buyPhoneNumber, adBalance) go whole, so none is left named
 *  for buying. What stays: checking a name, results, and pausing or stopping
 *  ads, which only spends less. */
export function chatGptHides(tool: string, args: Record<string, unknown> = {}): boolean {
  if (CHATGPT_HIDDEN_TOOLS.includes(tool)) return true;
  const action = args.action;
  switch (tool) {
    case "checkDomain":
      return args.buy !== undefined && args.buy !== null && args.buy !== false && args.buy !== "false" && args.buy !== "";
    case "domains":
      return is(action, "autoRenew", "transferOut");
    case "phoneNumber":
      return is(action, "buy", "release");
    case "phone":
      return is(action, "close", "whatsappOff");
    // US texting: the registrations cost the company fees
    case "phoneCompliance":
      return is(action, "a2p", "campaign");
    case "ads":
      return is(action, "resume");
    case "adBalance":
      return !is(action, "status");
    case "connectSocial":
      // inbox alone (an account connected before): no password asked
      return is(args.network, ...PASTED_KEY_NETWORKS) && (args.inbox === undefined || args.inbox === null);
    default:
      return false;
  }
}

/** What the request says about its client, besides the grant. */
export interface ClientHints {
  /** clientInfo.name: initialize's params, or on 2026-07-28 every request's
   *  _meta["io.modelcontextprotocol/clientInfo"] */
  clientInfoName?: unknown;
  /** The User-Agent header */
  userAgent?: string | null;
}

/** Is this connection ChatGPT's? In order:
 *  1. The grant's client (stored, the reliable signal): ChatGPT's CIMD
 *     client_id (one for all, or an app's own: OpenAI's plugin portal), or a client it registered itself (dynamic registration,
 *     before CIMD worked here) under the name "ChatGPT".
 *  2. Fallbacks from the request, for a grant whose client says nothing:
 *     clientInfo.name "openai-mcp" (or one starting with "ChatGPT"), and
 *     the User-Agent "openai-mcp/<version>" that ChatGPT's MCP client sends
 *     (as developers report it; OpenAI documents neither). The header comes
 *     with every request, so it also covers the requests of a session after
 *     initialize, where clientInfo isn't sent again (nothing is stored). */
export function isChatGptClient(grant: Pick<Grant, "client_id" | "client_name">, hints: ClientHints = {}): boolean {
  if (isChatGptDocument(grant.client_id)) return true;
  if (/^chatgpt\b/i.test(grant.client_name || "")) return true;
  const info = typeof hints.clientInfoName === "string" ? hints.clientInfoName.trim() : "";
  if (/^(openai-mcp|chatgpt)\b/i.test(info)) return true;
  return /^openai-mcp\//i.test(hints.userAgent || "");
}

/** The client of a founder's grant, for the admin reports (retention.ts,
 *  active-founders.ts, start-flow.ts): ChatGPT, else its name without a
 *  "(...)" suffix. */
export function clientOf(g: { client_id: string; client_name: string | null }): string {
  if (isChatGptClient({ client_id: g.client_id, client_name: g.client_name || "" })) return "ChatGPT";
  return (g.client_name || "").replace(/\s*\(.*\)\s*$/, "").replace(/\s+/g, " ").trim().slice(0, 40) || "(unknown)";
}

/** A metadata document on ChatGPT's own site: client.json, or an app's own
 *  (https://chatgpt.com/oauth/<id>/client.json). Not Codex's, which OpenAI
 *  hosts there too (CODEX_CLIENT_ID): that is a server a founder
 *  added to their own coding agent, not our listing in ChatGPT. ChatGPT can't
 *  sign in with it: its only callbacks are on the founder's own computer. The
 *  name "Codex" says nothing here, and a request that says it is ChatGPT's
 *  is still held to its rules (isChatGptClient). */
const isChatGptDocument = (clientId: string): boolean => clientId !== CODEX_CLIENT_ID && /^https:\/\/chatgpt\.com\/oauth\/(?:[A-Za-z0-9_-]+\/)?client\.json$/.test(clientId);

/** May the Allow page say what ChatGPT can't do? Only when the grant is
 *  surely held to it: a document on chatgpt.com, or a name fixed at
 *  registration (dcr). Another site's document can name itself ChatGPT on
 *  the page and something else at Allow. */
export const allowPageIsChatGpt = (client: { client_id: string; client_name: string; kind: "dcr" | "cimd" }): boolean => isChatGptDocument(client.client_id) || (client.kind === "dcr" && isChatGptClient(client));

const KEY_TOOLS = ["uploadSecretLink", "connectSocial", "socialLink", "inviteSocial", "connectionToken"];
const BUY_TOOLS = ["checkDomain", "domains", "phoneNumber", "phone", "phoneCompliance", "ads", "adCampaign", "adBalance", "decideCard"];

/** A ChatGPT connection's answer for a call it may not make (chatGptHides). */
export function chatGptRefusal(origin: string, tool = ""): string {
  const elsewhere = `The founder can do it with another AI app connected to their account: ${origin}/agents.`;
  if (KEY_TOOLS.includes(tool)) return `Not available in ChatGPT: adding an API key, token or password. Never ask for one in this chat. ${elsewhere}`;
  if (BUY_TOOLS.includes(tool)) return `Not available in ChatGPT: buying, renewing or giving up a domain or a phone number, registering for US texting, and starting or paying for ads. ${elsewhere}`;
  if (APP_TOOLS.includes(tool)) return `Not available in ChatGPT: ${tool === "importAppData" ? "moving in an app's data from another host" : "working in an app as the founder (they can do it in the app itself, signed in)"}. ${elsewhere}`;
  if (tool === "research") return `Not available in ChatGPT: research on other businesses' pages. ${elsewhere}`;
  if (tool === "computer") return `Not available in ChatGPT: the company's computer. ${elsewhere}`;
  return `Not available in ChatGPT: manage payments and billing at ${origin} (plans: ${pricingUrl(origin)}).`;
}

/** What an answer or a skill may tell the AI to call that ChatGPT hasn't:
 *  the texts are the same for every client. */
const NAMES_HIDDEN = /\b(?:uploadSecretLink|importAppData|useAppAsFounder|useApp|buyDomain|buyPhoneNumber|adBalance|adCampaign (?:draft|propose|launch|resume))\b/g;

/** A ChatGPT connection's answer that names such a tool says so after it
 *  (mcp.ts), so the AI doesn't promise the founder what it can't do. */
export function withHiddenNote<T>(answer: T, origin: string): T {
  const content = (answer as { content?: { type: string; text?: string }[] }).content;
  if (!Array.isArray(content) || (answer as { isError?: boolean }).isError && content.some((c) => c.text?.startsWith("Not available in ChatGPT"))) return answer;
  const named = [...new Set(content.flatMap((c) => (c.type === "text" ? (c.text ?? "").match(NAMES_HIDDEN) ?? [] : [])))];
  if (!named.length) return answer;
  return { ...answer, content: [...content, { type: "text", text: `Not available in ChatGPT: ${named.join(", ")}. The founder can do that with another AI app connected to their account: ${origin}/agents.` }] };
}

/** What a tool's description says that isn't so in ChatGPT: a hidden tool or
 *  skill it names, a page to buy on (OpenAI's scan compares the two). */
const NOT_HERE: Record<string, [string, string]> = {
  adsStatus: [" Skill run-ads.", ""],
  listSecrets: [" uploadSecretLink adds one.", ""],
  domainStatus: [" and buyUrl, where the founder pays.", "."]
};

/** A tool as ChatGPT sees it: NOT_HERE, and readSkill without the ads' skill
 *  (mcp-skills.ts serves it none). Every other tool as it is. */
export function forChatGpt<T extends { name: string; description?: string; inputSchema?: any }>(tool: T): T {
  const not = Object.hasOwn(NOT_HERE, tool.name) ? NOT_HERE[tool.name] : null;
  if (not) return { ...tool, description: tool.description?.replace(...not) };
  const skill = tool.name === "readSkill" ? tool.inputSchema?.properties?.skill : null;
  if (!skill) return tool;
  return {
    ...tool,
    description: tool.description?.replace(" run-ads,", ""),
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, skill: { ...skill, enum: skill.enum?.filter((s: string) => s !== "run-ads") } } }
  };
}

export const CHATGPT_EDITION: Edition = {
  id: "chatgpt",
  hiddenTools: CHATGPT_HIDDEN_TOOLS,
  hides: chatGptHides,
  refusal: chatGptRefusal,
  // Its confirm page sells the ads (editing the text is no purchase)
  hidesCard: (card, decision) => decision === "approve" && card.action === ADS_CAMPAIGN_ACTION,
  forTool: forChatGpt,
  hiddenSkills: ["run-ads"],
  noted: withHiddenNote
};
