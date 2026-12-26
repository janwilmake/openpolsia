// How each network posts a post card (social.ts has the accounts, the
// day's limits, the cards' publisher and the tools): one adapter per
// network, each in that network's module (social-linkedin.ts, social-x.ts,
// social-bluesky.ts, social-tiktok.ts, social-meta.ts, social-mastodon.ts,
// social-more.ts), exported with no top-level side effects;
// post-adapters-all.ts lists them (add yours there) and registers them
// (registerPostAdapter) when social.ts first needs one. The inbox's
// providers (inbox-providers.ts) have the same shape.
//
// - problem(c): before anything of the card posts, on any of its networks,
//   and before a platform's slot is taken: what keeps it off this network
//   (the text, its settings, the media's kind, count and size), or null.
//   social.ts's socialPublisher checks first what isn't the network's
//   (another person's TikTok or YouTube, Unipile's text only).
// - publish(env, row, text, payload, docs): the post, by the network's own
//   API. social.ts publishTo has checked the account (connected, not to be
//   connected again, whose yes it needs), ready (TikTok: the card's
//   settings), the day's limits (POSTS_PER_DAY per account and per company)
//   and dailyCap (caps.ts: X bills per post) before; a post person's own
//   account is recorded after. The answer: the post's url (and its ref, for
//   the replies, deleting and the numbers: social-posts.ts) or our own words
//   for why not, never the network's text.
// - video: the videos it takes (types, size, length) and, where the file
//   goes in parts before the post, one such step (social-video.ts sends,
//   compresses and waits). publish finds what the steps kept in
//   payload._video.data.
// - tooLong(text, max): the text alone (postTooLong: also the inbox's and
//   Unipile's); without it 3,000 characters (LinkedIn, and the networks
//   whose problem says more).
// - A card's thread and first comment (cards.ts postParts): replyMode
//   (default null: they join the text) is "chain" (each a reply to the one
//   before) or "comment" (on the post); row reads the channel's account
//   (Facebook: only with pages_manage_engagement). reply(env, row, chain,
//   text, payload, docs) posts one (chain: the refs so far, the post's
//   first; payload: its own images or video, X only); it takes a
//   place of dailyCap too, not of the day's posts. replyProblem(c) checks
//   its text (default: tooLong, X's with the account's own limit in its own).
// - The account (row) is social.ts's AccountRow: tokens are opened by the
//   network's module (social.ts accessToken, or its own), never returned,
//   logged or stored elsewhere.
import type { ReplyMode } from "../../platform/cards";
import type { CapKind } from "../../platform/caps";
import type { Env } from "../../platform/types";
import type { AccountRow, Posted, SocialNetwork } from "./social";
import type { DocLookup } from "./social-meta";
import { imagePostProblem, type ImageNetwork } from "./social-images";
import { mediaOf } from "./social-http";
import type { VideoRoute } from "./video-types";

/** What problem and replyProblem get: the card on one of its channels */
export interface PostCheck {
  env: Env;
  network: SocialNetwork;
  channel: string;
  text: string;
  /** The card's payload (a reply: its own images or video, {} without) */
  payload: Record<string, unknown>;
  docs?: DocLookup;
  /** The card's company (null: not known here) */
  companyId(): Promise<string | null>;
  /** The channel's account in that company (null: none, or it can't be read now) */
  account(companyId: string): Promise<AccountRow | null>;
}

export interface PostAdapter {
  network: SocialNetwork;
  problem(c: PostCheck): Promise<string | null>;
  /** What the card still lacks, checked before it takes a place of the day's posts (TikTok's settings) */
  ready?(payload: Record<string, unknown>): string | null;
  /** The platform's daily cap each post and reply takes a place of */
  dailyCap?: CapKind;
  publish(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<Posted>;
  tooLong?(text: string, max?: number): string | null;
  /** What videos it takes, and how one is sent ahead of the post (social-video.ts) */
  video?: VideoRoute;
  replyMode?(row: () => Promise<AccountRow | null>): ReplyMode | Promise<ReplyMode>;
  reply?(env: Env, row: AccountRow, chain: string[], text: string, payload?: Record<string, unknown>, docs?: DocLookup): Promise<{ ref: string; linked?: boolean } | { error: string }>;
  replyProblem?(c: PostCheck): Promise<string | null>;
}

export const POST_ADAPTERS: Partial<Record<string, PostAdapter>> = {};

export function registerPostAdapter(a: PostAdapter): void {
  POST_ADAPTERS[a.network] = a;
}

/** A text over a network's length, in the founder's words */
export const tooLongLine = (label: string, n: number, max: number, unit: string): string | null =>
  n > max ? `Too long for ${label}: ${n} of ${max} ${unit}. Shorten the text (decideApproval text) and approve again.` : null;

/** X, Bluesky and LinkedIn: the text (long), then the card's images
 *  (social-images.ts); more: what the account itself can't (X: a connection
 *  from before images) */
export async function textAndImages(c: PostCheck & { network: ImageNetwork }, long: string | null, more?: (companyId: string) => Promise<string | null>): Promise<string | null> {
  const media = mediaOf(c.payload);
  if (long || !media.length) return long;
  const id = await c.companyId();
  if (!id) return null;
  const why = more ? await more(id) : null;
  if (why) return why;
  return imagePostProblem(c.env, id, c.network, media, c.docs);
}

/** A reply as a post (X, Bluesky): its ref, or why not */
export const replyRef = (label: string, p: Posted): { ref: string } | { error: string } =>
  "error" in p ? p : p.ref ? { ref: p.ref } : { error: `${label} didn't say which post it made.` };
