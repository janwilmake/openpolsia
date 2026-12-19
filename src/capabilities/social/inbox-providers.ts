// The social inbox's providers (inbox.ts has the table, the tools and the
// poll): one per network, each in its own module (inbox-<network>.ts) that
// exports its InboxProvider and has no top-level side effects; inbox-all.ts
// lists them (add yours there) and registers them (registerInboxProvider)
// when inbox.ts first needs one.
//
// - poll(env, account, since): what came in since the cursor, OLDEST
//   FIRST, as a list or as {messages, cursor}. The cron (inbox.ts
//   pollSocialInboxes) stores cursor when given (the place read up to,
//   also when everything read was left out: X's newest_id), else the last
//   message's meta.cursor, else its receivedAt. meta.cursor is never stored
//   with the message. Where the network pages forward (Mastodon's
//   min_id, Bluesky's DM conversations) a cursor never passes what wasn't
//   read yet: a burst goes on at the next poll. Where it pages only back
//   from the newest (X mentions, Bluesky notifications) a burst larger than
//   a poll reads has its oldest skipped, and the account's note says so. since is null on
//   the first poll: return only the recent ones (a day or the network's
//   first page), never the whole history. Only social_account rows the
//   inbox reads are polled (inbox.ts READ_SQL: never a colleague's). Reads
//   count against SOCIAL_READS_PER_DAY (inbox-caps.ts), one per poll; the poll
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
// - A network whose accounts aren't social_account rows (WhatsApp's
//   sender, Unipile's accounts) has a network name of its own, a label
//   (how it reads: "WhatsApp", "LinkedIn (Unipile)"), and accounts(env,
//   companyId): the company's accounts in the AccountRow shape (no tokens
//   needed; last_error "reconnect" when it must be connected again; label
//   and handle, when set, name the account). Whether it is available is the
//   provider's to check (in accounts() and when sending). The inbox's cron
//   polls only social_account rows: such a network reads by its own webhook
//   or cron and calls ingestSocialMessages.
// - meta: what the agent puts on an answer (replySocial meta, a JSON object
//   of at most 1,200 characters; WhatsApp: a template {contentSid, variables}). metaProblem(meta, ctx)
//   (may be async: e.g. a template's real body asked of Twilio) checks it
//   when drafted and again when approved (without metaProblem,
//   meta is refused); it is stored on the card and given to reply and dm as
//   opts.meta. afterWindow(meta): true when an answer with this meta may go
//   after the DM's window_ends_at (an approved template); canDm and the
//   provider's send still apply.
import type { Env } from "../../platform/types";
import type { AccountRow } from "./social";
import type { InboxMessage, SocialMessage } from "./inbox";

/** A poll's messages and the place it read up to */
export interface InboxPoll {
  messages: InboxMessage[];
  cursor?: string | null;
  /** Run once the inbox has the messages and the cursor is stored (X DMs: each chat's place) */
  done?: () => Promise<void>;
}

/** What a send gets besides the text */
export interface InboxSendOpts {
  /** The answer's meta (replySocial meta), checked by metaProblem */
  meta?: Record<string, unknown>;
}

/** What metaProblem gets besides the meta */
export interface InboxMetaContext {
  env: Env;
  companyId: string;
  account: AccountRow;
  msg: SocialMessage;
  mode: "reply" | "dm" | "private_reply";
  text: string;
}

export interface InboxProvider {
  /** Lowercase letters and _ only, at most 20 (inbox.ts cleanInboxMessage): "whatsapp", "unipile_linkedin" */
  network: string;
  /** How the network reads when social.ts's NETWORK_LABEL doesn't have it */
  label?: string;
  /** The company's accounts of this network that aren't social_account rows (see the top) */
  accounts?(env: Env, companyId: string): Promise<AccountRow[]>;
  poll?(env: Env, account: AccountRow, since: string | null): Promise<InboxMessage[] | InboxPoll>;
  reply(env: Env, account: AccountRow, msg: SocialMessage, text: string, opts?: InboxSendOpts): Promise<{ url?: string }>;
  dm?(env: Env, account: AccountRow, msg: SocialMessage, text: string, opts?: InboxSendOpts): Promise<{ url?: string }>;
  privateReply?(env: Env, account: AccountRow, msg: SocialMessage, text: string, opts?: InboxSendOpts): Promise<{ url?: string }>;
  /** dm (and answering a DM message): null = allowed, else why not; the inbox's dmRefusal applies too */
  canDm?(msg: SocialMessage): string | null;
  /** private_reply: null = allowed, else why not (neither canDm nor dmRefusal apply) */
  canPrivateReply?(msg: SocialMessage): string | null;
  /** null = allowed, else why not (X: only posts that mention or quote the account) */
  canReply?(msg: SocialMessage): string | null;
  /** replySocial meta: null = fine, else why not. Without it, meta is refused */
  metaProblem?(meta: Record<string, unknown>, ctx: InboxMetaContext): string | null | Promise<string | null>;
  /** An answer with this meta may go after the DM's window_ends_at */
  afterWindow?(meta: Record<string, unknown>, ctx: InboxMetaContext): boolean;
  /** false: the cron leaves this network's accounts out now (they take no place in its batch). Without it: always polled */
  polls?(env: Env): boolean;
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
