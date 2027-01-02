// A post X didn't answer for may be up all the same (2 January 2027: reported
// as not posted, and it was live). So each try is kept on the card
// (cards.ts postClaimed, payload._tries), and nothing is sent again before
// the account's own posts since that try were read: the post is there (it
// counts as posted), it isn't (it may be sent), or X doesn't say (nothing is
// sent). On us, like the other looks of ours at X (x-costs.ts).
import type { PostTry } from "../../platform/cards";

/** One of the account's posts, as X gives it (text, or note_tweet's for a long one) */
export interface XOwnPost {
  id?: unknown;
  text?: unknown;
  note_tweet?: { text?: unknown };
  referenced_tweets?: unknown;
}
/** How long after a try X may still put it up: not sent again before */
export const SETTLE_MS = 60_000;
export const xLandedDeps = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

const plain = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();
const onlyLinks = (s: string) => s.split(" ").every((w) => !w || /^https?:\/\/|[^.]\.[^.]/.test(w));
const LINKS = /(?:\s*https:\/\/t\.co\/\w+)+\s*/;

/** Is this text on X the one that was sent? X makes t.co links of every link
 *  (also of "acme.com"), adds one for the media or the quoted post, escapes
 *  &, < and >, and puts @names before an answer. */
export function sameOnX(onX: string, sent: string, answer = false): boolean {
  const names = (s: string) => (answer ? s.replace(/^(?:@\w{1,15}\s+)+/, "") : s);
  const mine = names(plain(sent));
  const parts = names(plain(onX.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"))).split(LINKS).map((p) => p.trim());
  let at = 0;
  for (const [i, p] of parts.entries()) {
    const found = i === parts.length - 1 && p ? mine.length - p.length : mine.indexOf(p, at);
    if (found < at || !mine.startsWith(p, found)) return false;
    // Between two parts only the links that stood there (none: a picture's)
    if (!onlyLinks(mine.slice(at, found)) || (!i && found)) return false;
    at = found + p.length;
  }
  return onlyLinks(mine.slice(at));
}

const second = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";
/** The query for the account's posts from the first try (a minute earlier:
 *  clocks differ) to an hour after the last */
export const sinceTry = (t: PostTry, now = Date.now()) => {
  const end = Date.parse(t.last) + 3600_000;
  return new URLSearchParams({ max_results: "100", start_time: second(Date.parse(t.at) - 60_000), ...(end < now - 60_000 ? { end_time: second(end) } : {}), "tweet.fields": "note_tweet,referenced_tweets" });
};

/** The tried post among them */
export function landedIn(posts: readonly XOwnPost[], t: PostTry, replyTo?: string): { id: string; text: string } | null {
  for (const p of posts) {
    const refs = Array.isArray(p.referenced_tweets) ? p.referenced_tweets : [];
    const answers = refs.find((r: any) => r?.type === "replied_to")?.id;
    if (String(answers ?? "") !== (replyTo ?? "")) continue;
    const text = String(p.note_tweet?.text ?? p.text ?? "");
    if (/^\d{1,25}$/.test(String(p.id)) && t.texts.some((s) => sameOnX(text, s, !!replyTo))) return { id: String(p.id), text };
  }
  return null;
}
