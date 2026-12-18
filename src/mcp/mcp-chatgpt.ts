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
// Cursor, ...) is unchanged, and both brands have the same tools.
//
// Which connection is ChatGPT's: isChatGptClient, the one rule. Hiding only
// takes tools away, so a client that wrongly claims to be ChatGPT only loses
// them (no security check depends on it).
import type { Grant } from "./mcp-oauth";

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
  // plugin guidelines 4.2b); setRoutineTrigger's link takes a token
  "uploadSecretLink", "setRoutineTrigger",
  // Digital goods and services sold, and credit for them (5.1): ads
  "adCampaign"];

/** The networks whose account is connected with a pasted password, token or
 *  webhook address (social-connect.ts); the others sign in there. */
const PASTED_KEY_NETWORKS = ["bluesky", "telegram", "discord"];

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
    case "ads":
      return is(action, "resume");
    case "adBalance":
      return !is(action, "status");
    case "connectSocial":
      return is(args.network, ...PASTED_KEY_NETWORKS);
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
 *     client_id, or a client it registered itself (dynamic registration,
 *     before CIMD worked here) under the name "ChatGPT".
 *  2. Fallbacks from the request, for a grant whose client says nothing:
 *     clientInfo.name "openai-mcp" (or one starting with "ChatGPT"), and
 *     the User-Agent "openai-mcp/<version>" that ChatGPT's MCP client sends
 *     (as developers report it; OpenAI documents neither). The header comes
 *     with every request, so it also covers the requests of a session after
 *     initialize, where clientInfo isn't sent again (nothing is stored). */
export function isChatGptClient(grant: Pick<Grant, "client_id" | "client_name">, hints: ClientHints = {}): boolean {
  if (grant.client_id === CHATGPT_CLIENT_ID) return true;
  if (/^chatgpt\b/i.test(grant.client_name || "")) return true;
  const info = typeof hints.clientInfoName === "string" ? hints.clientInfoName.trim() : "";
  if (/^(openai-mcp|chatgpt)\b/i.test(info)) return true;
  return /^openai-mcp\//i.test(hints.userAgent || "");
}

/** The brand's pricing page (origin: the platform origin, the brand's host). */
export const pricingUrl = (origin: string) => `${origin}/pricing`;

/** The founder's billing page (pages/billing.ts): every client but
 *  ChatGPT's gets it (ChatGPT's get pricingUrl). */
export const BILLING_PATH = "/billing";
export const billingUrl = (origin: string) => `${origin}${BILLING_PATH}`;

const KEY_TOOLS = ["uploadSecretLink", "setRoutineTrigger", "connectSocial"];
const BUY_TOOLS = ["checkDomain", "domains", "phoneNumber", "phone", "ads", "adCampaign", "adBalance"];

/** A ChatGPT connection's answer for a call it may not make (chatGptHides). */
export function chatGptRefusal(origin: string, tool = ""): string {
  const elsewhere = `The founder can do it with another AI app connected to their account: ${origin}/agents.`;
  if (KEY_TOOLS.includes(tool)) return `Not available in ChatGPT: adding an API key, token or password. Never ask for one in this chat. ${elsewhere}`;
  if (BUY_TOOLS.includes(tool)) return `Not available in ChatGPT: buying, renewing or giving up a domain or a phone number, and starting or paying for ads. ${elsewhere}`;
  return `Not available in ChatGPT: manage payments and billing at ${origin} (plans: ${pricingUrl(origin)}).`;
}
