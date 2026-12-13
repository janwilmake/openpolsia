// Exa (https://exa.ai/docs): search on the public web and a page's text, for
// who a founder is (founder-lookup.ts) and the tools webSearch and webContent
// (mcp-web.ts), paid by the founder as their usage (search-pay.ts).
// Off until the secret EXA_API_KEY is there and founders had 30 days' notice
// (exaOn): nothing calls it.
//
// What we send is the query or the page's address alone: no account or
// company ids, no email addresses (private-text.ts, by the callers). What comes back is outside text: capped
// here, and marked by whoever gives it to an AI (wrapUntrusted, cards.ts).
// Log the cost and the outcome, never the query.
import { readCapped } from "./net-guard";
import { USAGE_MARKUP_BPS } from "./usage";
import type { Env } from "./types";

/** The day founders were emailed that we add Exa (EXA_ADDED in
 *  wrangler.json, "2026-12-20"), in ms; null: not yet. From then on the
 *  privacy and security page name it (price-pages.ts, the exa blocks) and
 *  /account has "Don't look me up", whether the key is there or not. A
 *  scheduled version of the privacy page is a final text without blocks: it
 *  needs Exa written in, as a new version once it is locked
 *  (terms-versions.ts; a check says so). */
export function exaAdded(env: Pick<Env, "EXA_ADDED">): number | null {
  const t = Date.parse(env.EXA_ADDED || "");
  return Number.isFinite(t) ? t : null;
}
/** The DPA's notice for a new sub-processor (§5) */
const NOTICE_MS = 30 * 86400_000;

const API = "https://api.exa.ai";
/** Highlights and text are capped per result; this is for nonsense */
const MAX_ANSWER_BYTES = 2_000_000;

/** What Exa asks per call (micro-dollars): a search of type auto with up to
 *  10 results and their contents, or one page's text (https://exa.ai/docs/admin/pricing,
 *  read 13 Dec 2026: $7 and $1 per 1,000) */
const COST = { search: 7_000, contents: 1_000 } as const;
export type ExaCall = keyof typeof COST;
/** Our price: cost + 10%, as all usage */
export const exaPrice = (what: ExaCall): number => Math.ceil((COST[what] * (10_000 + USAGE_MARKUP_BPS)) / 10_000);

/** In use: the key is there and the notice's 30 days are over */
export const exaOn = (env: Pick<Env, "EXA_API_KEY" | "EXA_ADDED">, now = Date.now()): boolean => !!env.EXA_API_KEY && now >= (exaAdded(env) ?? Infinity) + NOTICE_MS;

export interface ExaResult {
  title: string;
  url: string;
  /** The passages that fit the query */
  highlight: string;
  /** The start of the page, when asked for (textChars) */
  text: string;
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** One call, its JSON object. Throws a short reason on anything else: slow,
 *  down, over its limits, or an answer that isn't what the docs say. */
async function exa(env: Pick<Env, "EXA_API_KEY">, what: ExaCall, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  if (!env.EXA_API_KEY) throw new Error("exa: off");
  // The timeout covers the body too
  const res = await fetch(`${API}/${what}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": env.EXA_API_KEY },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`exa: ${res.status}`);
  }
  let v: unknown = null;
  try {
    v = JSON.parse(new TextDecoder().decode(await readCapped(res, MAX_ANSWER_BYTES)));
  } catch (e) {
    if ((e as Error)?.name === "TimeoutError") throw e;
  }
  if (!v || typeof v !== "object" || !Array.isArray((v as { results?: unknown }).results)) throw new Error("exa: not an answer");
  // Dearer than the price we ask for it: for us to look at, the founder pays the same
  const total = Number((v as { costDollars?: { total?: unknown } }).costDollars?.total);
  if (total * 1e6 > COST[what] + 1) console.error("exa: cost above our price", what, total);
  return v as Record<string, unknown>;
}

/** Search the public web: at most `limit` (10) results with a web address. */
export async function exaSearch(
  env: Pick<Env, "EXA_API_KEY">,
  o: { query: string; category?: "people" | "company"; limit: number; highlightChars?: number; textChars?: number; timeoutMs?: number }
): Promise<ExaResult[]> {
  const highlightChars = o.highlightChars ?? 300;
  const v = await exa(
    env,
    "search",
    {
      query: o.query,
      type: "auto",
      ...(o.category ? { category: o.category } : {}),
      numResults: Math.min(10, o.limit),
      contents: { highlights: { maxCharacters: highlightChars }, ...(o.textChars ? { text: { maxCharacters: o.textChars } } : {}) }
    },
    o.timeoutMs ?? 15_000
  );
  return (v.results as Record<string, unknown>[])
    .map((r) => ({
      title: str(r?.title, 200),
      url: str(r?.url, 500),
      highlight: (Array.isArray(r?.highlights) ? r.highlights.filter((h) => typeof h === "string").join(" ") : "").slice(0, highlightChars),
      text: str(r?.text, o.textChars ?? 0)
    }))
    .filter((r) => /^https?:\/\/[^/\s]+/i.test(r.url))
    .slice(0, o.limit);
}

/** One page's text. Exa answers 200 also when it can't read the page: the
 *  reason is then in statuses. Throws when there is no text. */
export async function exaContent(env: Pick<Env, "EXA_API_KEY">, o: { url: string; textChars: number; timeoutMs?: number }): Promise<{ title: string; text: string }> {
  const v = await exa(env, "contents", { urls: [o.url], text: { maxCharacters: o.textChars } }, o.timeoutMs ?? 20_000);
  const r = (v.results as Record<string, unknown>[])[0];
  const text = str(r?.text, o.textChars).trim();
  if (!text) throw new Error("exa: no text");
  return { title: str(r?.title, 200), text };
}
