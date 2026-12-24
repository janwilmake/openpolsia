// What X's reads for socialMedia engagement (x-engagement.ts) cost the
// company, apart so /billing (payments/finances.ts, daily-costs.ts) reads
// the kind's name without loading the social code (as unipile-price.ts).

/** X's pay-per-use prices, USD per resource returned, before the mark-up.
 *  Source: https://docs.x.com/x-api/getting-started/pricing, read 24 Dec
 *  2026 ("Read operations: charged per resource returned"): "Posts: Read
 *  $0.005 per resource", "User: Read $0.010 per resource". The people that
 *  GET /2/tweets/:id/liking_users and /retweeted_by return are users. Not
 *  X's Owned Reads ($0.001): those are only for the developer app owner's
 *  own data, never a founder's. X counts a resource once per UTC day
 *  ("deduplicated within a 24-hour UTC day window"). */
export const X_READ_PRICES = { postUsd: 0.005, userUsd: 0.01 } as const;
/** Our mark-up, as on every resold service (Jan, 24 Dec 2026: cost + 10%; phone.ts PHONE_MARKUP_BPS) */
export const X_READS_MARKUP_BPS = 1000;
const micros = (usd: number) => Math.round((usd * 1_000_000 * (10_000 + X_READS_MARKUP_BPS)) / 10_000);
/** What the wallet pays per post read and per profile read (micro-dollars, with the mark-up) */
export const X_POST_READ_MICROS = micros(X_READ_PRICES.postUsd);
export const X_PROFILE_READ_MICROS = micros(X_READ_PRICES.userUsd);
/** wallet_ledger's kind, and its name on /billing */
export const X_READS_KIND = "x_reads";
export const X_READS_LABEL = "X reads";
