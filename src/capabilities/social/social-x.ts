// X posting (social.ts has its sign-in and tokens): a post with images
// (social-images.ts), a card's thread as replies, the inbox's answers
// (inbox-x.ts), and how long a post may be (X Premium's own). A video goes
// to X in parts before the post (sendXVideo: /2/media/upload/initialize,
// append, finalize, then its status until X processed it). Each post and
// reply takes a place of the platform's cap (caps.ts x_post: X bills per
// post). Its adapter: post-adapters.ts.
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { H264, MOV, MP4, WEBM, part, passing, withToken, type SendContext, type SendStep, type VideoLimits, sentVideo } from "./video-types";
import { X_MEDIA, X_MEDIA_RECONNECT, postImagesOf, readImages, uploadXImage, type PostImages } from "./social-images";
import { NETWORK_LABEL, X_API, X_HANDLE, accessToken, call, hasScope, markReconnect, reconnectLine, refused, type AccountRow, type Posted } from "./social";
import { replyRef, textAndImages, tooLongLine, type PostAdapter, type PostCheck } from "./post-adapters";

/** X's length: links count 23, most scripts 1 per character, the rest 2. */
export function xLength(text: string): number {
  let n = 0;
  const rest = text.normalize("NFC").replace(/https?:\/\/[^\s]+/gi, () => {
    n += 23;
    return "";
  });
  for (const ch of rest) {
    const c = ch.codePointAt(0)!;
    n += c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247) ? 1 : 2;
  }
  return n;
}
/** X's length for everyone, and for an account with X Premium (any paid plan) */
const X_MAX = 280;
const X_PREMIUM_MAX = 25_000;

/** X knows the connection may upload media (media.write); a connection
 *  whose grant wasn't stored: tried */
export const xMediaAllowed = (row: Pick<AccountRow, "scopes">) => !row.scopes || hasScope(row, "media.write");

/** Has this X account a paid plan (X Premium)? Asked at X (subscription_type
 *  of the signed-in account) only for a text over 280 or a video, each time,
 *  so a plan that ended counts at once. No answer: no. */
async function xPremium(env: Env, row: AccountRow, retried = false): Promise<boolean> {
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return false;
  const r = await call(`${X_API.me}?user.fields=subscription_type`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (r.status === 401 && !retried) return xPremium(env, row, true);
  const plan = r.status === 200 ? r.json?.data?.subscription_type : null;
  return typeof plan === "string" && !!plan && plan.toLowerCase() !== "none";
}

// ---------- Video ----------

/** X's own sizes: 512 MB and 20 minutes, with X Premium 16 GB and 6 hours
 *  (500 MB here: a round number under it) */
async function xVideoLimits(env: Env, row: AccountRow): Promise<VideoLimits> {
  const reads = { types: [MP4, MOV, WEBM], codecs: H264, minSeconds: 0.5 };
  return (await xPremium(env, row)) ? { ...reads, maxBytes: 16_000_000_000, maxSeconds: 6 * 3600 } : { ...reads, maxBytes: 500_000_000, maxSeconds: 20 * 60, note: " without X Premium" };
}
/** Parts of 8 MB, two at a time */
const X_PART_BYTES = 8 * 1024 * 1024;
const X_PARTS_AT_ONCE = 2;
const X_ID = /^\d{1,25}$/;

/** One step of a video's way to X. data: id (X's media id), seg (the parts
 *  X has), fin (all sent: X is processing it), restarts. */
async function sendXVideo(c: SendContext): Promise<SendStep> {
  const { file } = c;
  const d = c.data as { id?: string; seg?: number; fin?: boolean; restarts?: number };
  if (!xMediaAllowed(c.row)) return { error: X_MEDIA_RECONNECT };
  const api = async (url: string, init: () => RequestInit, ms?: number) =>
    withToken(c, (token) => {
      const i = init();
      return call(url, { ...i, headers: { ...(i.headers as Record<string, string>), Authorization: `Bearer ${token}` } }, ms);
    });
  const no = async (status: number, what: string): Promise<SendStep> => {
    console.log("x video failed", what, status);
    if (status === 401) {
      await markReconnect(c.env.DB, c.row);
      return { error: reconnectLine("x") };
    }
    if (status === 403 && !hasScope(c.row, "media.write")) return { error: X_MEDIA_RECONNECT };
    if (passing(status)) return { error: `X didn't take the video (${status || "no answer"}). Approve again to retry.`, retry: true };
    // The upload is gone or refused: from the start, twice at most
    if (what !== "initialize" && (d.restarts ?? 0) < 2) return { data: { restarts: (d.restarts ?? 0) + 1 }, part: 0, wait: 5_000 };
    return { error: `X didn't take the video ${file.name} (${status}): nothing was posted there. Check its format and length, then approve again.` };
  };
  if (!d.id) {
    const r = await api(`${X_MEDIA.upload}/initialize`, () => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ media_type: file.type, total_bytes: file.size, media_category: "tweet_video" }) }));
    if ("error" in r) return r;
    const id = String(r.json?.data?.id || "");
    return r.status >= 200 && r.status < 300 && X_ID.test(id) ? { data: { ...d, id, seg: 0 } } : no(r.status < 300 ? 0 : r.status, "initialize");
  }
  const state = (r: { json: any }): SendStep | null => {
    const p = r.json?.data?.processing_info;
    if (p?.state === "failed") return { error: `X couldn't process the video ${file.name}: use an MP4 with H.264, then approve again.`, press: true };
    if (p && p.state !== "succeeded") return { data: { ...d, fin: true }, part: 0.99, wait: Math.min(60, Math.max(1, Number(p.check_after_secs) || 5)) * 1000 };
    return null;
  };
  if (d.fin) {
    const r = await api(`${X_MEDIA.upload}?command=STATUS&media_id=${d.id}`, () => ({ headers: { Accept: "application/json" } }));
    if ("error" in r) return r;
    return r.status === 200 ? (state(r) ?? { data: d, done: true }) : no(r.status, "status");
  }
  const seg = d.seg ?? 0;
  const count = Math.ceil(file.size / X_PART_BYTES);
  if (seg < count) {
    const sent = await Promise.all(
      Array.from({ length: Math.min(X_PARTS_AT_ONCE, count - seg) }, async (_, i) => {
        const n = seg + i;
        const bytes = await part(file, n * X_PART_BYTES, Math.min(file.size, (n + 1) * X_PART_BYTES));
        return api(
          `${X_MEDIA.upload}/${d.id}/append`,
          () => {
            const body = new FormData();
            body.append("segment_index", String(n));
            body.append("media", new Blob([bytes], { type: "application/octet-stream" }), "part");
            return { method: "POST", body };
          },
          120_000
        );
      })
    );
    // The parts X has, up to the first it didn't take
    let have = 0;
    for (const r of sent) {
      if ("error" in r) return r;
      if (r.status < 200 || r.status > 299) return have ? { data: { ...d, seg: seg + have }, part: (seg + have) / count, wait: 3_000 } : no(r.status, "append");
      have++;
    }
    return { data: { ...d, seg: seg + have }, part: (0.98 * (seg + have)) / count };
  }
  const r = await api(`${X_MEDIA.upload}/${d.id}/finalize`, () => ({ method: "POST" }));
  if ("error" in r) return r;
  return r.status >= 200 && r.status < 300 ? (state(r) ?? { data: { ...d, fin: true }, done: true }) : no(r.status, "finalize");
}

async function postX(env: Env, row: AccountRow, text: string, retried = false, replyTo?: string, media?: PostImages, video?: string): Promise<Posted> {
  if (media?.paths.length && !xMediaAllowed(row)) return { error: X_MEDIA_RECONNECT };
  const imgs = media?.paths.length && !video ? await readImages(env, usedIn(row), "x", media.paths, media.alt, media.docs) : [];
  if ("error" in imgs) return imgs;
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const ids: string[] = video ? [video] : [];
  for (const img of imgs) {
    const u = await uploadXImage(token, img);
    if ("status" in u) {
      if (u.status === 401 && !retried) return postX(env, row, text, true, replyTo, media, video);
      if (u.status === 401) {
        await markReconnect(env.DB, row);
        return { error: reconnectLine("x") };
      }
      // No media permission on this token (a connection whose grant wasn't stored, from before media.write)
      if (u.status === 403 && !hasScope(row, "media.write")) return { error: X_MEDIA_RECONNECT };
      console.log("x media upload failed", u.what, u.status);
      return { error: `X didn't take the image ${img.name} (${u.status || "no answer"}): nothing was posted there. Check its format and size, then approve again.` };
    }
    ids.push(u.id);
  }
  const r = await call(X_API.tweets, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text, ...(ids.length ? { media: { media_ids: ids } } : {}), ...(replyTo ? { reply: { in_reply_to_tweet_id: replyTo } } : {}) })
  });
  if (r.status === 401 && !retried) return postX(env, row, text, true, replyTo, media, video);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("x") };
  }
  const id = r.json?.data?.id;
  if (r.status !== 201 || typeof id !== "string" || !/^\d{1,25}$/.test(id)) {
    console.log("x post failed", r.status);
    if (video && r.status === 403) return { error: "X refused the post with this video (403): the account may not post a video this long. Use a shorter video, or X Premium, then approve again." };
    return { error: refused("x", r.status === 201 ? 0 : r.status) };
  }
  return { url: row.handle && X_HANDLE.test(row.handle) ? `https://x.com/${row.handle}/status/${id}` : `https://x.com/i/status/${id}`, ref: id };
}

/** A reply on X from the account (the social inbox: inbox-x.ts). The
 *  caller took the x_post cap's place. */
export const xReplyPost = (env: Env, row: AccountRow, text: string, replyTo: string) => postX(env, row, text, false, replyTo);

const xTooLong = (text: string, max = X_MAX) => tooLongLine(NETWORK_LABEL.x, xLength(text), max, "characters (a link counts 23)");
/** The text, with the account's own limit when it is over 280 */
async function accountTooLong(c: PostCheck): Promise<string | null> {
  const long = xTooLong(c.text);
  if (!long) return long;
  const id = await c.companyId();
  const row = id && (await c.account(id));
  return row ? xTooLong(c.text, (await xPremium(c.env, row)) ? X_PREMIUM_MAX : X_MAX) : long;
}

export const xPost: PostAdapter = {
  network: "x",
  // X: a connection from before images (no media.write) can't upload them
  problem: async (c) => textAndImages({ ...c, network: "x" }, await accountTooLong(c), async (id) => {
    const row = await c.account(id);
    return row && !xMediaAllowed(row) ? X_MEDIA_RECONNECT : null;
  }),
  dailyCap: "x_post",
  video: { limits: xVideoLimits, send: sendXVideo },
  publish: (env, row, text, payload, docs) => postX(env, row, text, false, undefined, postImagesOf(payload, docs), sentVideo(payload)?.id),
  tooLong: xTooLong,
  replyMode: () => "chain",
  reply: async (env, row, chain, text) => replyRef(NETWORK_LABEL.x, await postX(env, row, text, false, chain[chain.length - 1])),
  replyProblem: accountTooLong
};
