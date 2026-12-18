// Instagram, a Facebook Page and Threads in the social inbox (inbox.ts):
// the providers, listed in inbox-all.ts (no top-level side effects here).
// Messages come in by Meta's webhook (social-meta-inbox.ts, which imports
// this module, never the other way); this module
// sends the answers, only with META_INBOX "1".
//
// - reply: Instagram /{comment}/replies on the account's own posts, and the
//   account's /mentions (media_id, comment_id) for a mention in someone
//   else's comment or post; Facebook /{comment or post}/comments as the
//   Page; Threads a reply container (reply_to_id), as posting does. A DM
//   message: answered by DM.
// - dm (Instagram messaging, Messenger's Send API): the core's dmRefusal
//   lets it through only within the window_ends_at the webhook set (24
//   hours after the person's last DM: Meta's standard window). Messenger's
//   messaging_type RESPONSE; no message tag (HUMAN_AGENT is not used).
// - privateReply: one DM in answer to a public comment (recipient
//   {comment_id}), within 7 days of it, not on a live comment
//   (canPrivateReply). Once per comment: claimed in meta_private_reply
//   (migration 0142) before it is sent, so a second is refused (closed).
//   Meta's 200 counts as sent; only a 4xx frees the claim (no answer or a
//   5xx: it may have gone). Once they answer it, DMs open for 24 hours.
// - Every refusal is an InboxError in our own words; Meta's text is never
//   passed on. A connection without the inbox permissions is told to
//   connect again before anything is sent.
import { InboxError, type InboxProvider } from "./inbox-providers";
import { metaOf, type SocialMessage } from "./inbox";
import { META_LABEL, fbGraph, hasMetaScope, idOf, markReconnect, metaAccessToken, metaAuth, metaInboxOn, metaReply, post, reconnectLine, tokenDead, type Answer, type MetaNetwork } from "./social-meta";
import type { Env } from "../../platform/types";
import type { AccountRow } from "./social";

/** A private reply: within this long of the comment */
export const PRIVATE_REPLY_MS = 7 * 86400_000;
export const EXTERNAL_ID = /^[A-Za-z0-9_.:=+/$-]{1,300}$/;
export const META_ID = /^\d{1,30}(_\d{1,30})?$/;
export const extId = (v: unknown) => {
  const s = idOf(v);
  return EXTERNAL_ID.test(s) ? s : "";
};
export const metaId = (v: unknown) => {
  const s = idOf(v);
  return META_ID.test(s) ? s : "";
};
/** DM lengths Meta takes: Instagram 1,000, Messenger 2,000 */
const DM_MAX: Record<"instagram" | "facebook", number> = { instagram: 1000, facebook: 2000 };

/** Swapped by tests: the clock. */
export const metaSendDeps = { now: () => Date.now() };

const label = (row: AccountRow) => META_LABEL[row.network as MetaNetwork] || row.network;

function check(env: Env, row: AccountRow, msg: SocialMessage, scopes: string[]): void {
  if (!metaInboxOn(env)) throw new InboxError("The inbox on Meta's networks isn't on yet.");
  if (row.network !== msg.network || row.account_key !== msg.account_key) throw new InboxError("This message isn't for that account.", { close: true });
  const missing = row.scopes ? scopes.filter((s) => !hasMetaScope(row, s)) : [];
  if (missing.length) throw new InboxError(`This ${label(row)} connection wasn't given ${missing.join(", ")}: the founder connects it again (connectSocial) and allows it, then approves again.`);
}

function refused(n: MetaNetwork, r: Answer, what: string): string {
  const e = r.json?.error || {};
  const code = Number(e.code);
  const sub = Number(e.error_subcode);
  if (r.status === 0 || r.status >= 500) return `${META_LABEL[n]} didn't answer: the ${what} may have gone anyway. Check before approving again.`;
  // Instagram's 10 is also an account that isn't professional any more, or a permission not given
  if (n === "instagram" && code === 10 && sub !== 2534022 && sub !== 2018278) return `Instagram refused the ${what}: check that the account is still a professional (business or creator) one, then the founder connects it again (connectSocial) and allows everything asked.`;
  if (sub === 2018278 || sub === 2534022 || code === 10) return `${META_LABEL[n]} refused the ${what}: outside the 24 hours after the person's last message (Meta's rule for DMs).`;
  if (code === 551 || sub === 1545041) return `${META_LABEL[n]} refused the ${what}: the person isn't available (blocked the account or left).`;
  // Meta's "The account owner has disabled access to Instagram Direct Messaging"
  if (n === "instagram" && code === 200 && what !== "reply") return `Instagram refused the ${what}: the founder turns on "Allow access to messages" in the Instagram app (Settings → Messages and story replies → Message controls → Connected tools), then approves again.`;
  if (r.status === 429 || code === 4 || code === 32 || code === 613) return `${META_LABEL[n]} is limiting sends right now (${r.status}). Approve again later.`;
  return `${META_LABEL[n]} refused the ${what} (${r.status}).`;
}

async function auth(env: Env, row: AccountRow): Promise<Record<string, string>> {
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") throw new InboxError(token.error);
  return metaAuth(env, row.network as MetaNetwork, token);
}

/** Meta's answer: a 200 is sent (its id when usable); else an InboxError. */
async function sent(env: Env, row: AccountRow, r: Answer, what: string, field = "id"): Promise<{ url?: string; ref?: string }> {
  const n = row.network as MetaNetwork;
  if (tokenDead(r)) {
    await markReconnect(env.DB, row);
    throw new InboxError(reconnectLine(n));
  }
  if (r.status !== 200) throw new InboxError(refused(n, r, what));
  const id = extId(r.json?.[field]);
  return id ? { ref: id } : {};
}

const dmLength = (n: "instagram" | "facebook", text: string) => {
  if ([...text].length > DM_MAX[n]) throw new InboxError(`Too long for a ${META_LABEL[n]} DM: at most ${DM_MAX[n]} characters. Shorten it and approve again.`);
};

/** A DM to the message's author (the core checked their 24 hours). */
async function sendDm(env: Env, row: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }> {
  const n = row.network as MetaNetwork;
  if (n === "threads") throw new InboxError("Threads has no DMs through its API: answer in public (mode reply).", { close: true });
  check(env, row, msg, [n === "instagram" ? "instagram_manage_messages" : "pages_messaging"]);
  const user = metaId(msg.author_id);
  if (!user || user.includes("_")) throw new InboxError(`${META_LABEL[n]}: who to write to isn't known.`, { close: true });
  dmLength(n, text);
  const a = await auth(env, row);
  const r = await post(`${fbGraph(env)}/${row.account_id}/messages`, {
    recipient: JSON.stringify({ id: user }),
    message: JSON.stringify({ text }),
    ...(n === "facebook" ? { messaging_type: "RESPONSE" } : {}),
    ...a
  });
  return sent(env, row, r, "DM", "message_id");
}

/** A public answer to a comment or mention (a DM message: a DM). */
async function sendReply(env: Env, row: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }> {
  const n = row.network as MetaNetwork;
  if (msg.kind === "dm") return sendDm(env, row, msg, text);
  const target = metaId(msg.external_id);
  if (n === "threads") {
    check(env, row, msg, ["threads_manage_replies"]);
    if (!target) throw new InboxError("Threads: what to answer isn't known.", { close: true });
    const r = await metaReply(env, row, [target], text);
    if ("error" in r) throw new InboxError(r.error);
    return {};
  }
  check(env, row, msg, [n === "instagram" ? "instagram_manage_comments" : "pages_manage_engagement"]);
  if (!target) throw new InboxError(`${META_LABEL[n]}: what to answer isn't known.`, { close: true });
  const a = await auth(env, row);
  if (n === "instagram") {
    if (msg.kind === "mention") {
      // Someone else's comment or post: through the account's /mentions (a
      // reply to that comment, or a comment on that post)
      const meta = metaOf(msg);
      const media = metaId(meta.media_id) || metaId(msg.thread_ref);
      if (!media) throw new InboxError("Instagram: the post of this mention isn't known.", { close: true });
      const r = await post(`${fbGraph(env)}/${row.account_id}/mentions`, { media_id: media, ...(meta.in === "comment" ? { comment_id: target } : {}), message: text, ...a });
      return sent(env, row, r, "reply");
    }
    return sent(env, row, await post(`${fbGraph(env)}/${target}/replies`, { message: text, ...a }), "reply");
  }
  // A comment: a reply in its thread; a mention: a comment on that post
  return sent(env, row, await post(`${fbGraph(env)}/${target}/comments`, { message: text, ...a }), "reply");
}

const privateReplyEnds = (msg: Pick<SocialMessage, "received_at">) => {
  const at = Date.parse(msg.received_at);
  return Number.isFinite(at) ? at + PRIVATE_REPLY_MS : 0;
};

/** Why no private reply to this message (null: one may go). */
function privateReplyRefusal(msg: SocialMessage): string | null {
  const n = msg.network;
  if (n !== "instagram" && n !== "facebook") return `${META_LABEL[n as MetaNetwork] || n} has no private replies: answer in public (mode reply).`;
  if (msg.kind !== "comment") return "A private reply answers a comment: this isn't one. Use mode dm (when they messaged the account) or reply.";
  if (metaOf(msg).live) return "Instagram allows a private reply to a live comment only during the live video.";
  if (!metaId(msg.external_id)) return `${META_LABEL[n]}: the comment isn't known.`;
  const ends = privateReplyEnds(msg);
  if (ends <= metaSendDeps.now()) return `Too late for a private reply: Meta allows one within 7 days of the comment (until ${new Date(ends).toISOString().slice(0, 16).replace("T", " ")} UTC).`;
  return null;
}

/** One DM in answer to a public comment, within 7 days of it, once. */
async function sendPrivateReply(env: Env, row: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }> {
  const n = row.network as MetaNetwork;
  const why = privateReplyRefusal(msg);
  if (why) throw new InboxError(why, { close: true });
  if (n !== "instagram" && n !== "facebook") throw new InboxError("No private replies here.", { close: true });
  check(env, row, msg, n === "instagram" ? ["instagram_manage_comments", "instagram_manage_messages"] : ["pages_messaging"]);
  dmLength(n, text);
  const comment = metaId(msg.external_id);
  const a = await auth(env, row);
  // Claimed before it is sent: a second (or one at the same moment) is refused
  let claimed: unknown;
  try {
    claimed = await env.DB.prepare(
      `INSERT INTO meta_private_reply (network, comment_id, company_id, account_id, sent_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING comment_id`
    )
      .bind(n, comment, row.company_id, row.account_id, metaSendDeps.now())
      .first();
  } catch {
    throw new InboxError("Private replies aren't ready yet (a database update is pending). Approve again later.");
  }
  if (!claimed) throw new InboxError("A private reply to this comment went already: Meta allows one. Once they answer it, DMs are open for 24 hours.", { close: true });
  const r = await post(`${fbGraph(env)}/${row.account_id}/messages`, {
    recipient: JSON.stringify({ comment_id: comment }),
    message: JSON.stringify({ text }),
    ...a
  });
  try {
    return await sent(env, row, r, "private reply", "message_id");
  } catch (e) {
    // Refused by Meta (4xx): not sent, the claim goes so it can be tried
    // again. No answer or a 5xx: kept, it may have gone.
    if (r.status >= 400 && r.status < 500) {
      await env.DB.prepare(`DELETE FROM meta_private_reply WHERE network = ? AND comment_id = ?`).bind(n, comment).run().catch(() => {});
    }
    throw e;
  }
}

const noThreadsDm = "Threads has no DMs through its API: answer in public (mode reply).";

export const instagramInbox: InboxProvider = {
  network: "instagram",
  reply: sendReply,
  dm: sendDm,
  privateReply: sendPrivateReply,
  // The window itself is the core's (dmRefusal on the webhook's window_ends_at)
  canDm: () => null,
  canPrivateReply: privateReplyRefusal,
  canReply: (msg) => (msg.kind === "mention" && !metaId(metaOf(msg).media_id) && !metaId(msg.thread_ref) ? "Instagram: the post of this mention isn't known: answer in the Instagram app." : null)
};

export const facebookInbox: InboxProvider = {
  network: "facebook",
  reply: sendReply,
  dm: sendDm,
  privateReply: sendPrivateReply,
  canDm: () => null,
  canPrivateReply: privateReplyRefusal
};

export const threadsInbox: InboxProvider = {
  network: "threads",
  reply: sendReply,
  // A Threads message is never a DM: a dm mode is refused
  canDm: () => noThreadsDm,
  canPrivateReply: () => "Threads has no private replies: answer in public (mode reply)."
};
