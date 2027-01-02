// A post X didn't answer for may be up all the same (2 January 2027: reported
// as not posted, and it was live). So each try is kept on the card
// (cards.ts postClaimed, payload._tries), and nothing is sent again before
// the account's own posts since that try were read: the post is there (it
// counts as posted), it isn't (it may be sent), or X doesn't say (nothing is
// sent). On us, like the other looks of ours at X (x-costs.ts).
import type { PostTry } from "../../platform/cards";

type Links = { urls?: { url?: unknown; expanded_url?: unknown }[] };
/** One of the account's posts, as X gives it (text, or note_tweet's for a long one) */
export interface XOwnPost {
  id?: unknown;
  text?: unknown;
  entities?: Links;
  note_tweet?: { text?: unknown; entities?: Links };
  referenced_tweets?: unknown;
}
/** How long after a try X may still put it up: not sent again before */
export const SETTLE_MS = 60_000;
export const xLandedDeps = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

/** One wording for both sides: no "https://", "www." or last "/", X's two
 *  hosts and a post's address (with or without the handle) as one, one space */
const plain = (s: string) =>
  s.normalize("NFC").toLowerCase().replace(/https?:\/\/(?:www\.)?/g, "").replace(/\b(?:x|twitter)\.com\/\w+(?:\/web)?\/status\/(\d+)\S*/g, "x.com/$1").replace(/\/(?=\s|$)/g, "").replace(/\s+/g, " ").trim();
/** Its words without what may be a link */
const words = (s: string) => plain(s).split(" ").filter((w) => !/[^.]\.[^.]/.test(w)).join(" ");

/** Is this post on X the text that was sent? X makes t.co links of every
 *  link (also of "acme.com") and says what each stands for, adds one for the
 *  media, escapes &, < and >, and puts @names before an answer. "maybe":
 *  the same words, but not the same links, or no words to go by. */
export function sameOnX(p: XOwnPost, sent: string, answer = false): boolean | "maybe" {
  const from = p.note_tweet ?? p;
  const urls = [p.entities, p.note_tweet?.entities].flatMap((e) => (Array.isArray(e?.urls) ? e.urls : []));
  let onX = String(from.text ?? "");
  for (const u of urls) {
    const to = String(u?.expanded_url ?? "");
    if (u?.url && to) onX = onX.split(String(u.url)).join(/\/status\/\d+\/(?:photo|video)\/\d+$/.test(to) ? " " : to);
  }
  onX = onX.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const names = (s: string) => (answer ? s.replace(/^\s*(?:@\w{1,15}\s+)+/, "") : s);
  const mine = names(sent);
  onX = names(onX);
  if (plain(mine) && plain(onX) === plain(mine)) return true;
  return words(onX) === words(mine) ? "maybe" : false;
}

const second = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";
/** The query for the account's posts from the first try (a minute earlier:
 *  clocks differ) to an hour after the last */
export const sinceTry = (t: PostTry, now = Date.now()) => {
  const end = Date.parse(t.last) + 3600_000;
  return new URLSearchParams({ max_results: "100", start_time: second(Date.parse(t.at) - 60_000), ...(end < now - 60_000 ? { end_time: second(end) } : {}), "tweet.fields": "entities,note_tweet,referenced_tweets" });
};

/** The tried post among them. taken: ids that are on our cards already, so
 *  another post's. "unknown": one may be it */
export function landedIn(posts: readonly XOwnPost[], t: PostTry, taken: readonly string[], replyTo?: string): { id: string; text: string } | null | "unknown" {
  let maybe = false;
  for (const p of posts) {
    const id = String(p.id);
    const refs = Array.isArray(p.referenced_tweets) ? p.referenced_tweets : [];
    const answers = refs.find((r: any) => r?.type === "replied_to")?.id;
    if (!/^\d{1,25}$/.test(id) || taken.includes(id) || String(answers ?? "") !== (replyTo ?? "")) continue;
    const same = t.texts.map((s) => sameOnX(p, s, !!replyTo));
    if (same.includes(true)) return { id, text: String(p.text ?? "") };
    maybe ||= same.includes("maybe");
  }
  return maybe ? "unknown" : null;
}
