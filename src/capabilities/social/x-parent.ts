// The X post a post card answers or quotes (post-parent.ts), looked up when
// the card is proposed and again when it is approved: whose it is, its text,
// and whether X lets this account answer it.
//
// X's rules for apps that aren't on its Enterprise plan (docs.x.com):
// - A reply only to a post whose author mentioned this account or quoted one
//   of its posts, anything else "will be rejected"
//   (x-api/posts/manage-tweets/integrate). They name no exception for the
//   account's own older posts, nor say whether a quote made with a link
//   counts: those are tried, marked unsure (the founder reads that X may
//   refuse). Another account's post without either is refused here.
// - No quote_tweet_id (x-api/posts/create-post): a quote is the post's link
//   at the end of the text (social-x.ts quoteLine), an ordinary post with a
//   link to X.
// A post of X's own is read once per proposal (caps.ts x_read, and
// X_READS_PER_DAY per company; paid: x-costs.ts), one more to see what it
// quotes; a card of the company costs nothing. Whose post it is, by name: the
// account's own handle, someone the company knows already (x-known.ts), else
// asked of X and paid once the card may go on; without credit for it the card
// has no name.
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { channelNetwork } from "../../platform/cards";
import { NETWORK_LABEL, X_API, X_HANDLE, accountLabel, call, channelAccount, reconnectLine, type AccountRow } from "./social";
import { X_READS_PER_DAY, mentionsOnPurpose, readXNames, withToken, xPeopleProblem } from "./x-read";
import { bookPostReads, xReadRefusal } from "./x-costs";
import { knownXNames, learnXNames, type XName } from "./x-known";
import { X_NAME_READ_MICROS } from "./x-price";
import { PARENT_KEYS, PARENT_VERB, excerpt, parentChannels, parentState, parentsOf, xPostRef, xPostUrl, type ParentCard, type PostParent, type PostParents } from "./post-parent";

const at = (handle: string | null | undefined) => (handle && X_HANDLE.test(handle) ? `@${handle}` : "");
const cantAnswer = (whose: string, us: string) =>
  `X lets apps reply only to posts that mention ${us || "the account"} or quote it. This post is ${whose} and does neither, so X would refuse the reply.`;

interface XPost {
  author: string;
  text: string;
  isReply: boolean;
  quoted: string | null;
}
async function readPost(env: Env, companyId: string, row: AccountRow, id: string): Promise<XPost | { error: string }> {
  const poor = await xReadRefusal(env, companyId, 1);
  if (poor) return { error: poor };
  if (!(await reserveDailyLimit(env.DB, `x_read:${row.company_id}`, X_READS_PER_DAY))) return { error: `X: ${X_READS_PER_DAY} posts read today, the most a day. Try again tomorrow.` };
  if (!(await reserveDailyCap(env.DB, "x_read"))) return { error: "Reading from X is paused for today on our side. Try again tomorrow." };
  const q = new URLSearchParams({ "tweet.fields": "author_id,text,note_tweet,referenced_tweets" });
  const r = await withToken(env, row, (token) => call(`${X_API.tweets}/${id}?${q}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } }));
  if ("error" in r) return r;
  if (r.status === 402) return { error: "Reading from X is paused on our side for now. Try again later." };
  const why = xPeopleProblem(r, "post", row);
  if (why) return { error: why.error };
  await bookPostReads(env, companyId, row.account_id, [id], "the post a card quotes or answers");
  const d = r.json?.data || {};
  const refs: any[] = Array.isArray(d.referenced_tweets) ? d.referenced_tweets : [];
  const quoted = refs.find((x) => x?.type === "quoted" && /^\d{1,25}$/.test(String(x.id)));
  return {
    author: String(d.author_id),
    text: String(d.note_tweet?.text || d.text || ""),
    isReply: refs.some((x) => x?.type === "replied_to"),
    quoted: quoted ? String(quoted.id) : null
  };
}

async function fromCard(env: Env, companyId: string, row: AccountRow, key: (typeof PARENT_KEYS)[number], channel: string, c: ParentCard): Promise<PostParent | { error: string }> {
  const p = c.payload;
  // Its post from the same account first: by X's account, not the channel's name
  const from = await Promise.all(parentChannels(p).map(async (ch) => ({ ch, acc: await channelAccount(env.DB, companyId, ch, c.proposed_by).catch(() => null) })));
  const { ch, acc: theirs } = from.find((f) => f.acc?.account_id === row.account_id) ?? from.find((f) => f.ch === channel) ?? from[0] ?? { ch: "", acc: null };
  if (!ch) return { error: `The post card it ${PARENT_VERB[key]} doesn't go to X: only a post on X can be ${key === "quote" ? "quoted" : "answered"}.` };
  if (!theirs && !p._posted?.[ch]) return { error: `The post it ${PARENT_VERB[key]} has no connected X account to go out from: connect it first (connectSocial x).` };
  const handle = at((p._posted?.[ch] && xPostRef(String(p._posted[ch]))?.handle) || theirs?.handle);
  const own = theirs ? theirs.account_id === row.account_id : handle.toLowerCase() === at(row.handle).toLowerCase() && !!handle;
  const asked = mentionsOnPurpose(String(p.text || ""), row.handle, !!p.replyTo);
  // It quotes a post of ours: with its link, as our quotes are
  const quotesUs = !!p.quote && parentsOf(p).quote?.author === row.account_id;
  if (key === "replyTo" && !own && !asked && !quotesUs) {
    const us = at(row.handle);
    return { error: `${cantAnswer(handle ? `${handle}'s` : "another account's", us)} What works: quote it instead (quote in place of replyTo)${p._posted?.[ch] ? "" : us ? `, or have that post mention ${us} in its text (X limits mentions made by apps too, so it may still refuse)` : ""}, or reply in the X app once it is out.` };
  }
  const parent: PostParent = { card: c.id, channel: ch, by: handle, text: excerpt(p.text), account: row.account_id, ...(theirs ? { author: theirs.account_id } : {}), ...(key === "replyTo" && !asked ? { unsure: true as const } : {}) };
  const s = parentState(() => c, parent);
  if (s.at === "gone") return { error: `The post it ${PARENT_VERB[key]} ${s.why}.` };
  return s.at === "posted" ? { ...parent, id: s.id, url: s.url } : parent;
}

async function fromX(env: Env, companyId: string, row: AccountRow, key: (typeof PARENT_KEYS)[number], ref: { id: string; handle: string | null }, sql: any): Promise<PostParent | { error: string }> {
  const post = await readPost(env, companyId, row, ref.id);
  if ("error" in post) return post;
  const own = post.author === row.account_id;
  const asked = mentionsOnPurpose(post.text, row.handle, post.isReply);
  let who: XName | undefined = own ? undefined : knownXNames(sql, [post.author])[0];
  if (key === "replyTo" && !own && !asked) {
    // ... or it quotes one of ours: who wrote what it quotes
    const quoted = post.quoted ? await readPost(env, companyId, row, post.quoted) : null;
    if (!quoted || "error" in quoted || quoted.author !== row.account_id) return { error: `${cantAnswer(who ? `${at(who.handle)}'s` : "someone else's", at(row.handle))} What works: quote it instead (quote in place of replyTo), or reply in the X app.` };
  }
  if (!own && !who && !(await xReadRefusal(env, companyId, 1, X_NAME_READ_MICROS))) {
    const { names } = await readXNames(env, row, companyId, [post.author]);
    learnXNames(sql, names, row.account_key);
    who = names[0];
  }
  const by = at(own ? row.handle : who?.handle);
  return { id: ref.id, url: xPostUrl(ref.id, by.slice(1)), by, text: excerpt(post.text), account: row.account_id, author: post.author, ...(who ? { namedAt: who.at } : {}), ...(own ? {} : { outside: true }), ...(key === "replyTo" && own && !asked ? { unsure: true } : {}) };
}

/** What a post card answers and quotes, checked for the account it goes out
 *  from; sql: the company's own store (x-known.ts). A post on X looked up for this account before isn't read again. */
export async function xParents(env: Env, companyId: string, payload: Record<string, unknown>, by: string | null | undefined, cardOf: (id: string) => ParentCard | null, sql: any): Promise<{ parents: PostParents } | { error: string }> {
  const parents: PostParents = {};
  const keys = PARENT_KEYS.filter((k) => payload[k]);
  if (!keys.length) return { parents };
  const channel = (Array.isArray(payload.channels) ? payload.channels.map(String) : []).find((c) => channelNetwork(c) === "x") || "x";
  const row = await channelAccount(env.DB, companyId, channel, by).catch(() => null);
  if (!row) return { error: "A post with replyTo or quote goes out on X, and no X account is connected for it here (connectSocial x)." };
  if (row.last_error === "reconnect") return { error: reconnectLine("x") };
  for (const key of keys) {
    const ref = xPostRef(String(payload[key]));
    const was = parentsOf(payload)[key];
    let found: PostParent | { error: string };
    if (!ref) {
      const c = cardOf(String(payload[key]));
      if (!c && was?.id && was.account === row.account_id) found = was;
      else found = c ? await fromCard(env, companyId, row, key, channel, c) : { error: `The post card it ${PARENT_VERB[key]} isn't there (anymore).` };
    } else found = was?.id === ref.id && was.account === row.account_id ? was : await fromX(env, companyId, row, key, ref, sql);
    if ("error" in found) return { error: `${NETWORK_LABEL.x} (${accountLabel(row, false)}): ${found.error}` };
    parents[key] = found;
  }
  return { parents };
}
