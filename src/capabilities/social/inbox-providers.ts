// The social inbox's providers (inbox.ts has the table, the tools and the
// poll): one per network, each in its own module (inbox-<network>.ts) that
// exports its InboxProvider and has no top-level side effects; inbox-all.ts
// lists them (add yours there) and registers them (registerInboxProvider)
// when inbox.ts first needs one.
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
//   a comment. Each returns the new message's url when known.
// - A send function may check what only it can (its own records: a window,
//   a once-per-comment claim) and refuse by throwing an InboxError: its
//   message (our own words, never the network's text) is the card's result
//   for the founder; close: true closes the card (it can never go), else it
//   waits to be approved again. Any other error: a generic "didn't take it".
//   The day's cap place is given back on any throw.
// - The gates, checked when replySocial drafts and again when approved,
//   all must pass (so the stricter wins), per mode:
//     reply          canReply(msg) (on a DM message: as dm below)
//     dm             canDm(msg), then the inbox's own rule (inbox.ts
//                    dmRefusal): only someone who sent this account a DM
//                    first, and not past that DM's window_ends_at
//     private_reply  canPrivateReply(msg) only: no canDm, no dmRefusal (it
//                    is the answer to a public comment, allowed exactly
//                    where a DM may not be)
//   Each returns null when allowed, else why not (shown to the agent and
//   the founder). A provider's own window (from its records) goes in canDm
//   or its send's InboxError; the stored window_ends_at is the inbox's.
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
  /** dm (and answering a DM message): null = allowed, else why not; the inbox's dmRefusal applies too */
  canDm?(msg: SocialMessage): string | null;
  /** private_reply: null = allowed, else why not (neither canDm nor dmRefusal apply) */
  canPrivateReply?(msg: SocialMessage): string | null;
  /** null = allowed, else why not (X: only posts that mention or quote the account) */
  canReply?(msg: SocialMessage): string | null;
  /** How often the cron polls this network at most (default 15 minutes) */
  pollEveryMs?: number;
}

export const INBOX_PROVIDERS: Partial<Record<string, InboxProvider>> = {};

export function registerInboxProvider(p: InboxProvider): void {
  INBOX_PROVIDERS[p.network] = p;
}

/** An Error whose message is our own words, safe to show the founder (the
 *  card's result); close: the card is closed (it can never go), else it
 *  waits to be approved again */
export class InboxError extends Error {
  close: boolean;
  constructor(message: string, opts: { close?: boolean } = {}) {
    super(message);
    this.close = !!opts.close;
  }
}
