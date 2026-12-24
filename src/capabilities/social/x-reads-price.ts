// What X's reads for socialMedia engagement (x-engagement.ts) cost the
// company, apart so /billing (payments/finances.ts, daily-costs.ts) reads
// the kind's name without loading the social code (as unipile-price.ts).

/** X's pay-per-use prices, USD per resource returned, before the mark-up.
 *  Source: https://docs.x.com/x-api/getting-started/pricing, read 24 Dec
 *  2026 ("Read operations: charged per resource returned"): "Posts: Read
 *  $0.005 per resource"; for the people GET /2/tweets/:id/liking_users and
 *  /retweeted_by return, the page lists both "User: Read $0.010" and "Like:
 *  Read $0.001" and doesn't say which applies. Never more than cost + 10%:
 *  a profile from either list is charged at the LOWER BOUND, $0.001, until
 *  X's Developer Console shows what the first real calls cost (then this
 *  is set to that; Jan's money review of 24 Dec 2026). Not X's Owned Reads:
 *  those are only for the developer app owner's own data. X counts a
 *  resource once per UTC day ("deduplicated within a 24-hour UTC day
 *  window"). */
export const X_READ_PRICES = { postUsd: 0.005, profileUsd: 0.001 } as const;
/** Our mark-up, as on every resold service (Jan, 24 Dec 2026: cost + 10%; phone.ts PHONE_MARKUP_BPS) */
export const X_READS_MARKUP_BPS = 1000;
const micros = (usd: number) => Math.round((usd * 1_000_000 * (10_000 + X_READS_MARKUP_BPS)) / 10_000);
/** What the wallet pays per post read and per profile read (micro-dollars, with the mark-up) */
export const X_POST_READ_MICROS = micros(X_READ_PRICES.postUsd);
export const X_PROFILE_READ_MICROS = micros(X_READ_PRICES.profileUsd);
/** wallet_ledger's kind, and its name on /billing */
export const X_READS_KIND = "x_reads";
export const X_READS_LABEL = "X reads";
