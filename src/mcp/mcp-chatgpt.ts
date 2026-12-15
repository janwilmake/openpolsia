// ChatGPT connections (Jan's decision, December 2026: for now, maybe back
// later in another way): ChatGPT's plugin review takes no generic Stripe
// pass-through, no money moved by the model and no plans, subscriptions,
// upgrade or checkout links (Firmkit company files: research/submissions.md, section 3). So a
// ChatGPT connection doesn't get stripeRead, stripeWrite, billing (or the old
// stripeRequest), nor the usage wallet's tools (wallet, topUpLink,
// setWalletCap, autoRecharge: wallet-tools.ts): tools/list leaves them out, a call gets CHATGPT_REFUSAL,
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
export const CHATGPT_HIDDEN_TOOLS = ["stripeRead", "stripeWrite", "billing", "stripeRequest", "wallet", "walletSettings", "topUpLink", "setWalletCap", "autoRecharge", "confirmAction", "listInvites"];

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

/** A ChatGPT connection's answer for a hidden tool. */
export const chatGptRefusal = (origin: string) => `Not available in ChatGPT: manage payments and billing at ${origin} (plans: ${pricingUrl(origin)}).`;
