// Google Business Profile's reviews in the social inbox (inbox.ts, the
// providers' contract in inbox-providers.ts; listed in inbox-all.ts, no
// side effects here):
//
// - poll(since): the location's reviews new or changed since the cursor,
//   oldest first (kind review, the stars in meta.rating), and the cursor to
//   keep (it moves on also when nothing changed, and stays when a poll
//   couldn't read every changed review), at most every GBP_POLL_MINUTES. An edited review comes again with the same external
//   id: the inbox updates it in place (edited).
// - reply: the location's answer to a review (updateReply), only after the
//   founder approved its card; Google keeps one per review (a new one
//   replaces it). Only reviews: no comments, no DMs. A failure throws an
//   InboxError in our own words (close: it can never go).
// - social-gbp.ts does the requests (and deleteGbpReply, which the core has
//   no action for yet); this module hands it the account's token
//   (social.ts accessToken, renewed when it ran out).
import { InboxError, type InboxProvider } from "./inbox-providers";
import type { SocialMessage } from "./inbox";
import { accessToken, notAvailable, socialAvailable } from "./social";
import { GBP_POLL_MINUTES, pollGbpReviews, replyGbpReview, reviewIdOf } from "./social-gbp";

/** Why this message can't be answered from here, or null */
function refusal(msg: Pick<SocialMessage, "network" | "kind">): string | null {
  if (msg.network !== "gbp") return "Not a Google Business Profile message.";
  return msg.kind === "review" ? null : "Google Business Profile answers reviews only.";
}

export const gbpInbox: InboxProvider = {
  network: "gbp",
  pollEveryMs: GBP_POLL_MINUTES * 60_000,
  poll: async (env, account, since) =>
    account.network === "gbp" && socialAvailable(env, "gbp") ? pollGbpReviews(env, account, since, (force) => accessToken(env, account, force)) : { messages: [], cursor: since },
  canReply: (msg) => refusal(msg),
  canDm: () => "Google Business Profile has no messages to reviewers: answer the review in public (mode reply).",
  // No answer meta here (no metaProblem: the inbox refuses meta for gbp)
  reply: async (env, account, msg, text, _opts) => {
    const why = refusal(msg) || (account.network !== "gbp" || msg.account_key !== account.account_key ? "Google Business Profile answers its own location's reviews only." : null);
    if (why) throw new InboxError(why, { close: true });
    if (!socialAvailable(env, "gbp")) throw new InboxError(notAvailable("gbp"));
    const id = reviewIdOf(msg);
    if (!id) throw new InboxError("Google Business Profile: this review's id isn't known.", { close: true });
    const r = await replyGbpReview(env, account, id, text, (force) => accessToken(env, account, force));
    if ("error" in r) throw new InboxError(r.error, { close: !!r.close });
    return r;
  }
};
