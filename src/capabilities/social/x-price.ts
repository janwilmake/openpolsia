// What X's API costs a company: X's price + 10%, like every resold service.
// Prices, the start date and what a post card costs; the wallet is in
// x-costs.ts. Apart, so /billing (payments/finances.ts, daily-costs.ts), the
// terms and the approvals read them without loading the social code (as
// unipile-price.ts).

/** X's pay-per-use prices in USD, before the mark-up.
 *  Source: https://docs.x.com/x-api/getting-started/pricing, read 26 Dec 2026.
 *  Reads, per resource returned: "Posts: Read $0.005", "DM Event: Read
 *  $0.010", "User: Read $0.010" (who wrote a mention, a DM or the post a card
 *  answers or quotes: GET /2/users; read again 30 Dec 2026). For the people
 *  GET /2/tweets/:id/liking_users and /retweeted_by return, the page lists both "User: Read $0.010" and "Like: Read $0.001"
 *  and doesn't say which applies. Never more than cost + 10%: a profile from
 *  either list is charged at the LOWER BOUND, $0.001, until X's Developer
 *  Console shows what the first real calls cost (then this is set to that;
 *  Jan's money review of 24 Dec 2026). Not X's Owned Reads: those are only
 *  for the developer app owner's own data. Objects X adds through
 *  "expansions" are billed like any read since 22 Nov 2026, whether we need
 *  them or not: we ask for none (scripts/x-costs-test.ts;
 *  docs/social-apps/x.md). X counts a resource once per UTC
 *  day ("deduplicated within a 24-hour UTC day window"). */
export const X_READ_PRICES = { postUsd: 0.005, profileUsd: 0.001, dmUsd: 0.01, nameUsd: 0.01 } as const;
/** ... writes, per request: "Post: Create $0.015", "(with URL) $0.200" (a
 *  quote is the other post's link), "(summoned) $0.010" (a reply to someone
 *  who mentioned or quoted the account, also with a link: X's changelog of
 *  April 2026), "DM Interaction: Create $0.015", "Media Metadata $0.005"
 *  (an image's alt text). */
export const X_WRITE_PRICES = { postUsd: 0.015, linkPostUsd: 0.2, answerUsd: 0.01, dmUsd: 0.015, altUsd: 0.005 } as const;
/** Our mark-up, as on every resold service (Jan, 24 Dec 2026: cost + 10%; phone.ts PHONE_MARKUP_BPS) */
export const X_READS_MARKUP_BPS = 1000;
const micros = (usd: number) => Math.round((usd * 1_000_000 * (10_000 + X_READS_MARKUP_BPS)) / 10_000);
/** What the wallet pays (micro-dollars, with the mark-up) */
export const X_POST_READ_MICROS = micros(X_READ_PRICES.postUsd);
export const X_PROFILE_READ_MICROS = micros(X_READ_PRICES.profileUsd);
export const X_DM_READ_MICROS = micros(X_READ_PRICES.dmUsd);
/** The name of who wrote something (a profile looked up by its id) */
export const X_NAME_READ_MICROS = micros(X_READ_PRICES.nameUsd);
export const X_POST_MICROS = micros(X_WRITE_PRICES.postUsd);
export const X_LINK_POST_MICROS = micros(X_WRITE_PRICES.linkPostUsd);
export const X_ANSWER_MICROS = micros(X_WRITE_PRICES.answerUsd);
export const X_DM_MICROS = micros(X_WRITE_PRICES.dmUsd);
export const X_ALT_MICROS = micros(X_WRITE_PRICES.altUsd);
/** wallet_ledger's kind for all use of X (named when only reads were charged), and its name on /billing */
export const X_READS_KIND = "x_reads";
export const X_READS_LABEL = "X posts and reads";

/** From when posts, answers and the other reads on X are charged (free until
 *  then; who liked and reposted, x-engagement.ts, is charged since 24 Dec
 *  2026). The one place this date is set: the terms version with it
 *  (2027-02-01-e, terms-versions.ts) starts at this moment. The terms ask an
 *  email at least 30 days before a change that matters ("Changes to these
 *  terms"). Jan decided on 28 Dec 2026: no email, because only his own X
 *  accounts are connected. Another user connects X before this date: look
 *  again. If this moves, the pages move too: scripts/x-costs-test.ts names them. */
export const X_CHARGED = { from: "2027-02-01T00:00:00Z" };
export const xCharged = (now = Date.now()): boolean => now >= Date.parse(X_CHARGED.from);
/** "1 February 2027" */
export const X_FROM_LABEL = new Date(X_CHARGED.from).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Micro-dollars as a price, to the hundredth of a cent, at least two decimals: "$0.22", "$0.0165" */
export const xPrice = (m: number): string => {
  const [whole, part] = (m / 1_000_000).toFixed(4).split(".");
  return `$${whole}.${part.slice(0, 2)}${part.slice(2).replace(/0+$/, "")}`;
};

const URL_IN = /https?:\/\/[^\s]/i;
/** A bare domain ("acme.com/x"), which X mostly makes a link; not an email address or a file's name */
const DOMAIN_IN = /(?:^|[^\w@./-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+(?!(?:js|ts|tsx|jsx|mjs|json|css|html|png|jpe?g|gif|pdf|txt|csv|xml|ya?ml|mp4|zip)\b)(?:[a-z]{2,24}|[A-Z]{2,24})(?![\w@-]|\.\w)/;
export type XLink = "yes" | "maybe" | "no";
/** Does this text cost as a post with a link? maybe: X decides, so the
 *  link's price is taken, and the rest given back when X made no link */
export const xLinkIn = (text: string): XLink => (URL_IN.test(text) ? "yes" : DOMAIN_IN.test(text) ? "maybe" : "no");

type Payload = Record<string, any>;
/** One post on X as it goes out. payload: its own (media, alt texts; the
 *  card's first post: also what it quotes and answers) */
export function xPartCost(text: string, payload: Payload = {}): { micros: number; link: XLink } {
  const media: string[] = Array.isArray(payload.media) ? payload.media.map(String) : [];
  const video = !!payload.video || media.some((m) => /\.(mp4|m4v|mov|webm)$/i.test(m));
  const alts = video ? 0 : media.filter((_, i) => typeof payload.alt?.[i] === "string" && payload.alt[i].trim()).length;
  const parent = payload.replyTo ? payload._parents?.replyTo : null;
  // An answer to another account: X lets us only when that one mentions or quotes this one
  if (parent && parent.author !== parent.account) return { micros: X_ANSWER_MICROS + alts * X_ALT_MICROS, link: "no" };
  const link = payload.quote ? "yes" : xLinkIn(text);
  return { micros: (link === "no" ? X_POST_MICROS : X_LINK_POST_MICROS) + alts * X_ALT_MICROS, link };
}

/** What a post card still costs on these X channels: each post of it that
 *  isn't out yet (the post, its thread, the first comment) */
export function xCardCost(payload: Payload, channels: readonly string[]): { micros: number; posts: number } {
  const thread: Payload[] = (Array.isArray(payload.thread) ? payload.thread : []).map((t: unknown) => (typeof t === "string" ? { text: t } : ((t || {}) as Payload)));
  const parts: { text: string; own: Payload }[] = [
    { text: [payload.text, payload.link].filter(Boolean).join("\n\n"), own: payload },
    ...thread.filter((t) => t.text).map((t) => ({ text: String(t.text), own: t })),
    ...(payload.firstComment ? [{ text: String(payload.firstComment), own: {} }] : [])
  ];
  const open = channels.flatMap((ch) => parts.slice(payload._posted?.[ch] ? payload._refs?.[ch]?.length ?? 1 : 0));
  return { micros: open.reduce((sum, p) => sum + xPartCost(p.text, p.own).micros, 0), posts: open.length };
}

/** A channel on X: the network, or one account of it */
export const isX = (channel: string): boolean => channel === "x" || channel.startsWith("x:");
const said = (m: number, at: number, more = ""): string => {
  const price = `${xPrice(m)} from the wallet (X's price + 10%${more})`;
  return xCharged(at) ? price : `free now; from ${X_FROM_LABEL} ${price}`;
};
/** The card's price as the founder reads it before the yes, or null: it
 *  posts nothing on X. channels: the ones approving posts it on */
export function xCostLine(payload: Payload, channels: readonly string[], now = Date.now()): string | null {
  const { micros: m, posts } = xCardCost(payload, channels.filter(isX));
  return posts ? said(m, Math.max(now, Date.parse(payload.scheduledAt) || 0), posts > 1 ? `; ${posts} posts on X` : "") : null;
}
/** What posting on X costs, in one line: where someone allows it once for
 *  many posts (the posting rule, connecting an account) */
export function xPriceLine(now = Date.now()): string {
  const price = `each post on X costs ${xPrice(X_POST_MICROS)} from the company's wallet, with a link or a quote ${xPrice(X_LINK_POST_MICROS)} (X's price + 10%)`;
  return xCharged(now) ? price.replace("each", "Each") : `From ${X_FROM_LABEL} ${price}`;
}
/** What the inbox's own reads of X may cost a company (or a person, for
 *  their own account) a month ($3: about 545 mentions, or 270 DMs; 181
 *  mentions by as many new people, with their names) */
export const X_INBOX_MONTH_MICROS = 3_000_000;
/** What a person pays for their own X account in the inboxes they share it with (inbox-share.ts) */
export const xSharePriceLine = (now = Date.now()): string =>
  `${xCharged(now) ? "Reading" : `From ${X_FROM_LABEL} reading`} X costs its own person ${xPrice(X_POST_READ_MICROS)} a message and ${xPrice(X_NAME_READ_MICROS)} for each new name, from their wallet, once for all companies and at most ${xPrice(X_INBOX_MONTH_MICROS)} a month.`;
/** ... of an answer to a message on X (inbox.ts) */
export const xAnswerCostLine = (dm: boolean, now = Date.now()): string => said(dm ? X_DM_MICROS : X_ANSWER_MICROS, now);
