// What the tool "research" costs, and who has it (research.ts does the work).
// Apart and light, so /billing and the privacy switch's list read it without
// the catalogue (as social/x-price.ts).

/** ScrapeCreators' price in USD for one credit: $47 for 25,000, never
 *  expiring. Source: https://scrapecreators.com/pricing, read 1 Jan 2027.
 *  The larger pack is $0.99 per 1,000: buying it makes this lower. */
export const RESEARCH_CREDIT_USD = 47 / 25_000;
/** Our mark-up, as on every resold service (Jan, 1 Jan 2027: their cost + 10%) */
export const RESEARCH_MARKUP_BPS = 1000;
/** What the wallet pays for one credit (micro-dollars, with the mark-up) */
export const RESEARCH_CREDIT_MICROS = Math.round((RESEARCH_CREDIT_USD * 1_000_000 * (10_000 + RESEARCH_MARKUP_BPS)) / 10_000);
export const researchMicros = (credits: number): number => credits * RESEARCH_CREDIT_MICROS;
/** ... in dollars, up to the next hundredth of a cent: never less than what is taken */
export const researchUsd = (credits: number): number => Math.ceil(researchMicros(credits) / 100) / 10_000;
export const researchPrice = (credits: number): string => {
  const [whole, part] = researchUsd(credits).toFixed(4).split(".");
  return `$${whole}.${part.slice(0, 2)}${part.slice(2).replace(/0+$/, "")}`;
};

/** wallet_ledger's kind, and its name on /billing */
export const RESEARCH_KIND = "research";
export const RESEARCH_LABEL = "Research";

/** Who has it. founders false: only companies of the platform's own founder
 *  (computer-work.ts computerFor), who have every read. Then, for founders,
 *  the two groups of catalog.ts:
 *  - meta: Instagram, Facebook and Threads (their terms don't allow reading
 *    them this way, and our own Meta app asks for Meta's trust);
 *  - people: email addresses, followers, comments, someone's age: about
 *    persons rather than businesses.
 *  Before founders is true, in this order, each with Jan's yes:
 *  1. an agreement with ScrapeCreators that covers reads done for customers
 *     (the standard one is for a company's own reads);
 *  2. it as a sub-processor, announced with the notice our DPA promises
 *     (subprocessor-list.ts), and on the privacy page;
 *  3. the price on /pricing;
 *  4. what meta and people should be. */
export interface ResearchOpen {
  founders: boolean;
  meta: boolean;
  people: boolean;
}
export const RESEARCH_OPEN: ResearchOpen = { founders: false, meta: false, people: false };
