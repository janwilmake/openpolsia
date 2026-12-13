// webSearch and webContent: people and companies on the public web, and one
// page's text, through Exa (platform/exa.ts), paid by the caller as their
// usage (search-pay.ts: the allowance, then the wallet). Account tools: the
// caller's, whatever company they work on. Not listed, and unknown, without
// Exa in use (exaOn). Not on an agent trial's, a build's or an eval run's
// connection.
//
// What comes back is outside text: marked as data. What is sent is the
// query or the address alone, refused when it holds anyone's email address
// or a way in (private-text.ts), and neither is logged (mcp.ts LOGGED_ARGS, search-pay.ts logs the cost).
import { SearchKept, SearchRefused, paidSearch } from "../capabilities/payments/search-pay";
import { wrapUntrusted } from "../platform/cards";
import { exaContent, exaPrice, exaSearch, type ExaCall } from "../platform/exa";
import { hostBlockReason } from "../platform/net-guard";
import { hasEmail, hasSecretInUrl } from "../platform/private-text";
import type { Env } from "../platform/types";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";

const QUERY_MAX = 400;
const URL_MAX = 1000;
const LIMIT_MAX = 10;
const LIMIT_DEFAULT = 5;
/** A page's text as an AI gets it */
export const CONTENT_MAX = 12_000;
const KINDS = { people: "people", companies: "company", web: undefined } as const;
type Kind = keyof typeof KINDS;

const price = (what: ExaCall) => `$${(exaPrice(what) / 1e6).toFixed(3)}`;
const costs = (what: ExaCall, per: string) => ` Costs about ${price(what)} a ${per}, from the founder's free usage first, then their wallet.`;

const WEB_SEARCH: McpToolDef = {
  name: "webSearch",
  description:
    "Find people and companies on the public web for the founder's business: possible customers, partners and competitors. Answers with titles, addresses and a short passage each. For general questions use your own web search. The query goes to Exa, a search service: no private data or company secrets in it; one with an email address is refused.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: `Who or what to find, in plain words, e.g. "independent hat shops in Yorkshire" (at most ${QUERY_MAX} characters)` },
      kind: { type: "string", enum: Object.keys(KINDS), description: "people: public profiles; companies: company sites; web (default): any page" },
      limit: { type: "integer", minimum: 1, maximum: LIMIT_MAX, description: `How many results (1-${LIMIT_MAX}, default ${LIMIT_DEFAULT}); the price is the same` }
    },
    required: ["query"],
    additionalProperties: false
  }
};

const WEB_CONTENT: McpToolDef = {
  name: "webContent",
  description: `The text of one public page, e.g. one webSearch found (the first ${CONTENT_MAX.toLocaleString("en-US")} characters). For the founder's own sites and files use the company tools. The address goes to Exa, a search service: only public pages; one with a token, a login or an email address in it is refused.`,
  inputSchema: {
    type: "object",
    properties: { url: { type: "string", description: "The page's full address, https://..." } },
    required: ["url"],
    additionalProperties: false
  }
};

export const WEB_TOOL_NAMES = [WEB_SEARCH.name, WEB_CONTENT.name];

/** Both tools; a ChatGPT connection's texts name no price (mcp-chatgpt.ts) */
export const webTools = (chatgpt: boolean): McpToolDef[] => [
  { ...WEB_SEARCH, description: WEB_SEARCH.description + (chatgpt ? "" : costs("search", "search")) },
  { ...WEB_CONTENT, description: WEB_CONTENT.description + (chatgpt ? "" : costs("contents", "page")) }
];

const NO_EMAIL = "We send nobody's email address to a search service: leave it out.";

/** The page's address as it may be asked for, or why not */
function pageUrl(v: unknown): { url: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(typeof v === "string" ? v.trim() : "");
  } catch {
    return { error: "url: a page's full address, https://..." };
  }
  if (!["https:", "http:"].includes(u.protocol) || u.href.length > URL_MAX) return { error: `url: a page's full address, https://... (at most ${URL_MAX} characters)` };
  if (u.username || u.password || hasSecretInUrl(u.href)) return { error: "That address has what looks like a password, key or sign-in code in it, so it isn't sent to a search service. Use the page's public address, or open it yourself." };
  if (hasEmail(u.href)) return { error: `That address has what looks like an email address in it. ${NO_EMAIL}` };
  if (u.port || hostBlockReason(u.hostname)) return { error: "Only public pages: no private or local address or port in it, and none of our own (the company tools read those)." };
  u.hash = "";
  return { url: u.href };
}

export async function runWebTool(env: Env, o: { userId: string; origin: string; background: (p: Promise<unknown>) => void; chatgpt: boolean }, name: string, a: Record<string, unknown>): Promise<McpCallAnswer> {
  const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
  const fail = (error: string) => answer({ error }, true);
  try {
    if (name === WEB_SEARCH.name) {
      const query = typeof a.query === "string" ? a.query.trim() : "";
      if (!query || query.length > QUERY_MAX) return fail(`query: 1-${QUERY_MAX} characters.`);
      const kind = (a.kind ?? "web") as Kind;
      if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) return fail("kind: people, companies or web.");
      const limit = a.limit ?? LIMIT_DEFAULT;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > LIMIT_MAX) return fail(`limit: 1-${LIMIT_MAX}.`);
      if (hasEmail(query)) return fail(`The query has what looks like an email address in it ("someone at example.com" counts too). ${NO_EMAIL}`);
      const found = await paidSearch(env, o, "search", () => exaSearch(env, { query, category: KINDS[kind], limit: limit as number }));
      if (!found.length) return answer({ found: 0, note: "Nothing found. Other words, or another kind, may help." });
      return answer({ found: found.length, results: wrapUntrusted("web search results", found.map((r, i) => `${i + 1}. ${r.title || "(no title)"}\n${r.url}${r.highlight ? `\n${r.highlight}` : ""}`).join("\n\n")) });
    }
    const page = pageUrl(a.url);
    if ("error" in page) return fail(page.error);
    const got = await paidSearch(env, o, "contents", () => exaContent(env, { url: page.url, textChars: CONTENT_MAX }));
    return answer({ page: wrapUntrusted("a public web page", `${got.title || "(no title)"}\n${page.url}\n\n${got.text}`), ...(got.text.length >= CONTENT_MAX ? { cut: `Only the first ${CONTENT_MAX} characters.` } : {}) });
  } catch (e) {
    // ChatGPT gets no word on paying (mcp-chatgpt.ts)
    if (e instanceof SearchRefused) return fail(o.chatgpt && e.pay ? "There is no web search left for this account now." : e.message);
    // The reason only: never the query, the address or what came back
    console.error("web tool failed", name, String((e as Error)?.message || e).slice(0, 80));
    const failed = name === WEB_SEARCH.name ? "The search failed just now" : "That page couldn't be read";
    if (e instanceof SearchKept) return fail(`${failed}${o.chatgpt ? "" : `, and giving its price back (about ${price(name === WEB_SEARCH.name ? "search" : "contents")}) failed too, so it was charged. It is in our log`}. Don't try again now.`);
    return fail(name === WEB_SEARCH.name ? "The search failed just now; it cost nothing. Try again later, or use your own web search." : "That page couldn't be read; it cost nothing. Try another page, or open it yourself.");
  }
}
