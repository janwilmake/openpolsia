// The social inbox's providers (inbox.ts has the table, the tools and the
// poll): one per network, each in its own module (inbox-<network>.ts),
// which registers itself with registerInboxProvider and is imported for
// that in inbox-all.ts (add a provider's import there).
//
// - poll(env, account, since): what came in since the cursor, OLDEST
//   FIRST. The cron (inbox.ts pollSocialInboxes) stores the cursor of the
//   last message returned: its meta.cursor when the provider pages by its
//   own id (X's since_id, Mastodon's notification id, Bluesky's two
//   clocks), else its receivedAt. meta.cursor is never stored with the
//   message. since is null on the first poll: return only the recent ones
//   (a day or the network's first page), never the whole history. Reads
//   count against SOCIAL_READS_PER_DAY (caps.ts), one per poll; the poll
//   itself checks the network's own costs (X: x_read).
// - A network that pushes (a webhook: Telegram, Meta) calls
//   ingestSocialMessages itself; its poll may set the webhook up (once)
//   and return [].
// - reply(env, account, msg, text): answer in the thread (a comment's
//   reply, a mention's reply; on a DM: in that conversation). dm: a
//   direct message to msg's author. privateReply: Meta's private reply to
//   a comment. Each returns the new message's url when known, or throws an
//   Error whose message is our own words for the founder (never the
//   network's text).
// - canReply / canDm (msg): null when allowed, else why not (shown to the
//   agent and the founder). The inbox itself enforces "only someone who
//   messaged this account first, within window_ends_at" for every DM
//   (inbox.ts dmRefusal); canDm adds the network's own rules.
// - account is the social_account row (social.ts AccountRow): tokens are
//   opened by the provider (accessToken, or the sealed app password / bot
//   token), never returned, logged or stored elsewhere.
import type { Env } from "../../platform/types";
import type { AccountRow } from "./social";
import type { InboxMessage, SocialMessage } from "./inbox";

export interface InboxProvider {
  network: string;
  poll?(env: Env, account: AccountRow, since: string | null): Promise<InboxMessage[]>;
  reply(env: Env, account: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }>;
  dm?(env: Env, account: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }>;
  privateReply?(env: Env, account: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }>;
  /** null = allowed, else why not */
  canDm?(msg: SocialMessage): string | null;
  /** null = allowed, else why not (X: only posts that mention or quote the account) */
  canReply?(msg: SocialMessage): string | null;
  /** How often the cron polls this network at most (default 15 minutes) */
  pollEveryMs?: number;
}

export const INBOX_PROVIDERS: Partial<Record<string, InboxProvider>> = {};

export function registerInboxProvider(p: InboxProvider): void {
  INBOX_PROVIDERS[p.network] = p;
}

/** An Error whose message is our own words, safe to show the founder */
export class InboxError extends Error {}
