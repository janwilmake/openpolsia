// X posting (social.ts has its sign-in and tokens): a post with images
// (social-images.ts), a card's thread as replies, the inbox's answers
// (inbox-x.ts), and how long a post may be (X Premium's own). A video goes
// to X in parts before the post (sendXVideo: /2/media/upload/initialize,
// append, finalize, then its status until X processed it). Each post and
// reply takes a place of the platform's cap (caps.ts x_post), and is paid by
// the company (x-costs.ts). Its adapter: post-adapters.ts.
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { H264, MOV, MP4, WEBM, part, passing, withToken, type SendContext, type SendStep, type VideoLimits, sentVideo } from "./video-types";
import { X_MEDIA, X_MEDIA_RECONNECT, postImagesOf, readImages, uploadXImage, type PostImages } from "./social-images";
import { NETWORK_LABEL, X_API, X_HANDLE, accessToken, call, hasScope, markReconnect, reconnectLine, refused, type AccountRow, type Posted } from "./social";
import { parentsOf, xPostUrl } from "./post-parent";
import { SETTLE_MS, landedIn, sinceTry, xLandedDeps } from "./x-landed";
import type { PostLook, PostTry } from "../../platform/cards";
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

/** X granted media uploads. We ask for media.write; X's answer calls it
 *  "media" (seen on every connection stored in December 2026) */
const mediaGranted = (row: Pick<AccountRow, "scopes">) => hasScope(row, "media.write") || hasScope(row, "media");
/** The connection may upload media; one whose grant wasn't stored: tried */
export const xMediaAllowed = (row: Pick<AccountRow, "scopes">) => !row.scopes || mediaGranted(row);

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
/** Parts of 8 MB */
const X_PART_BYTES = 8 * 1024 * 1024;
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
    if (status === 403 && !mediaGranted(c.row)) return { error: X_MEDIA_RECONNECT };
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
    const bytes = await part(file, seg * X_PART_BYTES, Math.min(file.size, (seg + 1) * X_PART_BYTES));
    const r = await api(
      `${X_MEDIA.upload}/${d.id}/append`,
      () => {
        const body = new FormData();
        body.append("segment_index", String(seg));
        body.append("media", new Blob([bytes], { type: "application/octet-stream" }), "part");
        return { method: "POST", body };
      },
      120_000
    );
    if ("error" in r) return r;
    return r.status >= 200 && r.status < 300 ? { data: { ...d, seg: seg + 1 }, part: (0.98 * (seg + 1)) / count } : no(r.status, "append");
  }
  const r = await api(`${X_MEDIA.upload}/${d.id}/finalize`, () => ({ method: "POST" }));
  if ("error" in r) return r;
  return r.status >= 200 && r.status < 300 ? (state(r) ?? { data: { ...d, fin: true }, done: true }) : no(r.status, "finalize");
}

/** Why X refused a reply, when it says so (only matched against, never
 *  shown): the post it answers went, or X's rule on who may answer it */
function replyRefused(json: any): string | null {
  const said = [json?.title, json?.detail, ...(Array.isArray(json?.errors) ? json.errors : []).map((e: any) => e?.message || e?.detail)].map((v) => String(v || "").toLowerCase()).join(" ");
  if (/deleted|not visible|not found|no longer available/.test(said)) return "X: the post this replies to is gone (deleted, or not visible to this account).";
  if (/video/.test(said)) return null;
  if (/repl(y|ies)|mention|quot|not-authorized-for-resource/.test(said)) return "X refused this reply: it lets apps answer only posts that mention the account or quote it. What works: quote the post in a new card, or reply by hand in the X app.";
  return null;
}

/** A post on X as our answer. linked: its text has a link (its images or
 *  video may be one of them: then not known) */
function outOnX(row: AccountRow, id: string, said: unknown, media: boolean): Posted {
  const links = typeof said === "string" ? said.split("https://t.co/").length - 1 : null;
  const linked = links === null || (links === 1 && media) ? undefined : links > 0;
  return { url: row.handle && X_HANDLE.test(row.handle) ? `https://x.com/${row.handle}/status/${id}` : `https://x.com/i/status/${id}`, ref: id, ...(linked === undefined ? {} : { linked }) };
}

/** Is a post of an earlier try up (x-landed.ts)? null: no; "unknown": X doesn't say, or one may be it */
async function landedOnX(env: Env, row: AccountRow, t: PostTry, taken: PostLook["taken"] | undefined, replyTo: string | undefined, media: boolean, renewed = false): Promise<Posted | null | "unknown"> {
  const token = await accessToken(env, row, renewed);
  if (typeof token !== "string") return token;
  const r = await call(`${X_API.tweets.replace(/\/tweets$/, "")}/users/${encodeURIComponent(row.account_id)}/tweets?${sinceTry(t)}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (r.status === 401 && !renewed) return landedOnX(env, row, t, taken, replyTo, media, true);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("x") };
  }
  // (an empty list has no data, but its meta says 0)
  if (r.status !== 200 || (!Array.isArray(r.json?.data) && r.json?.meta?.result_count !== 0)) return "unknown";
  const it = landedIn(r.json.data ?? [], t, taken?.() ?? [], replyTo);
  return it === "unknown" ? it : it ? outOnX(row, it.id, it.text, media) : r.json.meta?.next_token ? "unknown" : null;
}
const X_UNSURE = "X didn't answer: it may have posted anyway. We don't see it on the account yet. Approve again in a minute: we look there first and post it only if it isn't up.";
const X_NO_WORD = "We can't tell whether this post is up on X: an earlier try got no answer, so it may have posted anyway. Nothing was sent now. Look at the account, or approve again in a few minutes.";

async function postX(env: Env, row: AccountRow, text: string, retried = false, replyTo?: string, media?: PostImages, video?: string, look?: PostLook): Promise<Posted> {
  const tried = retried ? undefined : look?.tried;
  if (tried) {
    const up = await landedOnX(env, row, tried, look?.taken, replyTo, !!(media?.paths.length || video));
    if (up === "unknown") return { error: X_NO_WORD, unsent: true };
    if (up) return "error" in up ? { ...up, unsent: true } : up;
    if (Date.now() - Date.parse(tried.last) < SETTLE_MS) return { error: X_UNSURE, unsent: true };
  }
  const since = new Date().toISOString();
  if (media?.paths.length && !xMediaAllowed(row)) return { error: X_MEDIA_RECONNECT };
  const imgs = media?.paths.length && !video ? await readImages(env, usedIn(row), "x", media.paths, media.alt, media.docs) : [];
  if ("error" in imgs) return imgs;
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const ids: string[] = video ? [video] : [];
  for (const img of imgs) {
    const u = await uploadXImage(token, img);
    if ("status" in u) {
      if (u.status === 401 && !retried) return postX(env, row, text, true, replyTo, media, video, look);
      if (u.status === 401) {
        await markReconnect(env.DB, row);
        return { error: reconnectLine("x") };
      }
      // No media permission on this token (a connection whose grant wasn't stored, from before media.write)
      if (u.status === 403 && !mediaGranted(row)) return { error: X_MEDIA_RECONNECT };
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
  if (r.status === 401 && !retried) return postX(env, row, text, true, replyTo, media, video, look);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("x") };
  }
  const id = r.json?.data?.id;
  if (r.status !== 201 || typeof id !== "string" || !/^\d{1,25}$/.test(id)) {
    console.log("x post failed", r.status);
    // No answer, or one that doesn't say it was refused: it may be up. Looked at twice, a moment later
    if ([0, 201, 408].includes(r.status) || r.status >= 500) {
      for (const ms of [2000, 5000]) {
        await xLandedDeps.sleep(ms);
        const up = await landedOnX(env, row, { at: since, last: since, texts: [text] }, look?.taken, replyTo, ids.length > 0);
        if (up && up !== "unknown" && !("error" in up)) return up;
      }
      return { error: X_UNSURE };
    }
    const why = replyTo && [400, 403, 404].includes(r.status) ? replyRefused(r.json) : null;
    if (why) return { error: why };
    if (video && r.status === 403) return { error: "X refused the post with this video (403): the account may not post a video this long. Use a shorter video, or X Premium, then approve again." };
    return { error: refused("x", r.status) };
  }
  return outOnX(row, id, r.json.data.text, ids.length > 0);
}

/** A reply on X from the account (the social inbox: inbox-x.ts). The
 *  caller took the x_post cap's place. */
export const xReplyPost = async (env: Env, row: AccountRow, text: string, replyTo: string): Promise<Posted> => {
  const out = await postX(env, row, text, false, replyTo);
  // (no try is kept of an answer, so the next yes doesn't look first: a person does)
  return "error" in out && out.error === X_UNSURE ? { error: refused("x", 0) } : out;
};

const xTooLong = (text: string, max = X_MAX) => tooLongLine(NETWORK_LABEL.x, xLength(text), max, "characters (a link counts 23)");
/** The text, with the account's own limit when it is over 280 */
async function accountTooLong(c: PostCheck): Promise<string | null> {
  const long = xTooLong(c.text);
  if (!long) return long;
  const id = await c.companyId();
  const row = id && (await c.account(id));
  return row ? xTooLong(c.text, (await xPremium(c.env, row)) ? X_PREMIUM_MAX : X_MAX) : long;
}

/** The end of a post that quotes one: its link. Not known yet (that post
 *  isn't out): one of the same length to X, for the checks; publishing
 *  never gets that far (cards.ts postClaimed). */
const quoteLine = (payload: Record<string, unknown>): string => (payload.quote ? `\n\n${parentsOf(payload).quote?.url || xPostUrl("0")}` : "");
/** The X post this one answers, once it is known */
const replyToId = (payload: Record<string, unknown>): string | undefined => (payload.replyTo ? parentsOf(payload).replyTo?.id : undefined);
/** The text (with the link of a post it quotes), then its images; a
 *  connection from before images (no media.write) can't upload them */
async function xProblem(card: PostCheck): Promise<string | null> {
  const c = { ...card, text: card.text + quoteLine(card.payload), network: "x" as const };
  return textAndImages(c, await accountTooLong(c), async (id) => {
    const row = await c.account(id);
    return row && !xMediaAllowed(row) ? X_MEDIA_RECONNECT : null;
  });
}
/** One post on X with its own images or video: a card's, one of its thread's,
 *  or an answer to an earlier post (replyTo: the post right before it) */
const sendPost = (env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: PostImages["docs"], replyTo?: string) =>
  postX(env, row, text + quoteLine(payload), false, replyTo, postImagesOf(payload, docs), sentVideo(payload)?.id, payload._look as PostLook | undefined);

export const xPost: PostAdapter = {
  network: "x",
  problem: xProblem,
  dailyCap: "x_post",
  video: { limits: xVideoLimits, send: sendXVideo },
  publish: (env, row, text, payload, docs) => sendPost(env, row, text, payload, docs, replyToId(payload)),
  tooLong: xTooLong,
  replyMode: () => "chain",
  reply: async (env, row, chain, text, payload, docs) => {
    const p = await sendPost(env, row, text, payload ?? {}, docs, chain[chain.length - 1]);
    return { ...replyRef(NETWORK_LABEL.x, p), ...("linked" in p ? { linked: p.linked } : {}) };
  },
  replyProblem: xProblem
};
