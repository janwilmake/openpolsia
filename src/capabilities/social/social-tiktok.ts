// TikTok posting (social.ts has its sign-in and tokens): the card's video
// (a company file) with the founder's settings, checked against TikTok's
// creator info right before, sent in chunks, then its status until it is
// published. Its adapter: post-adapters.ts.
import { TIKTOK_PRIVACY_LABEL, tiktokMissing, tiktokSettingsOf, type TikTokPrivacy } from "../../platform/cards";
import { FilesError } from "../files/files";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { NETWORK_LABEL, TIKTOK, TIKTOK_HANDLE, accessToken, call, cleanName, markReconnect, reconnectLine, refused, type AccountRow, type Answer, type Posted } from "./social";
import { tooLongLine, type PostAdapter } from "./post-adapters";
import { isVideoType, openMedia } from "./social-http";
import type { DocLookup } from "./social-meta";
import { MOV, MP4, WEBM, type VideoLimits } from "./video-types";
import { mp4Details } from "./social-youtube";

export interface CreatorInfo {
  username?: string;
  /** TikTok's display name (outside text) */
  nickname?: string;
  /** Who can see a post: this account's own options (a private account
   *  has followers instead of everyone) */
  privacy: TikTokPrivacy[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxSeconds: number | null;
}
type TikTokFailure = { error: string; code: string; status: number };

/** TikTok's error code (its own enum), or "": never shown as such. */
function tiktokCode(r: Answer): string {
  const c = r.json?.error?.code;
  return typeof c === "string" && /^[a-z_]{1,80}$/.test(c) ? c : "";
}
const tiktokJson = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" });

/** Why TikTok refused, in our own words (never TikTok's message). */
function tiktokRefused(code: string, status: number): string {
  switch (code) {
    case "unaudited_client_can_only_post_to_private_accounts":
      return 'TikTok takes only private posts from our app until it has reviewed it: the TikTok account must be private (TikTok: Settings and privacy → Privacy → Private account) and the post only for the account (decideApproval tiktok.privacy_level "SELF_ONLY"). Then approve again.';
    case "privacy_level_option_mismatch":
      return "TikTok doesn't offer this audience for this account: the founder picks one of the options socialMedia accounts shows for TikTok (decideApproval tiktok.privacy_level), then approves again.";
    case "spam_risk_too_many_posts":
      return "This TikTok account reached TikTok's own limit of posts for today (about 15, across every app). Approve again tomorrow.";
    case "spam_risk_user_banned_from_posting":
      return "TikTok doesn't let this account post right now: the founder checks the account in TikTok.";
    case "reached_active_user_cap":
      return "TikTok's daily limit of accounts posting through our app is reached. Approve again tomorrow.";
    case "scope_not_authorized":
    case "scope_permission_missed":
      return "The TikTok connection may not post videos: the founder connects it again (connectSocial) and leaves posting on.";
    case "rate_limit_exceeded":
      return "TikTok is limiting requests right now (429). Approve again in a minute.";
    case "invalid_param":
    case "invalid_params":
      return "TikTok refused the post's settings or video (400): check them and approve again.";
  }
  return refused("tiktok", status);
}

/** TikTok's creator info: what this account may post now (asked right
 *  before every post, as TikTok requires). */
export async function creatorInfo(token: string): Promise<CreatorInfo | TikTokFailure> {
  const r = await call(TIKTOK.creatorInfo, { method: "POST", headers: tiktokJson(token) });
  const code = tiktokCode(r);
  const d = r.json?.data;
  if (r.status !== 200 || code !== "ok" || !d || typeof d !== "object") return { error: tiktokRefused(code, r.status), code, status: r.status };
  const options = Array.isArray(d.privacy_level_options) ? d.privacy_level_options.map(String) : [];
  return {
    username: typeof d.creator_username === "string" && TIKTOK_HANDLE.test(d.creator_username) ? d.creator_username : undefined,
    nickname: cleanName(d.creator_nickname),
    privacy: (Object.keys(TIKTOK_PRIVACY_LABEL) as TikTokPrivacy[]).filter((p) => options.includes(p)),
    commentDisabled: d.comment_disabled === true,
    duetDisabled: d.duet_disabled === true,
    stitchDisabled: d.stitch_disabled === true,
    maxSeconds: Number.isInteger(d.max_video_post_duration_sec) && d.max_video_post_duration_sec > 0 ? d.max_video_post_duration_sec : null
  };
}

const MB = 1024 * 1024;
/** Chunks of 10 MB (TikTok: 5 to 64 MB each, the last up to 128 MB; a
 *  video under the chunk size goes in one) */
export const TIKTOK_CHUNK_BYTES = 10 * MB;
export function tiktokChunks(size: number): { chunkSize: number; count: number } {
  const chunkSize = size < TIKTOK_CHUNK_BYTES ? size : TIKTOK_CHUNK_BYTES;
  return { chunkSize, count: Math.max(1, Math.floor(size / chunkSize)) };
}
/** Waits between status checks: about 25 seconds in all, so the founder's approval doesn't hang (TikTok processes up to 512 MB in under 30; it allows 30 checks a minute) */
export const tiktokTiming = { pollMs: [2000, 3000, 5000, 5000, 10_000] };

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** Why a TikTok post failed after the upload (its fail_reason), in our words */
function tiktokFailed(reason: string): string {
  const why: Record<string, string> = {
    file_format_check_failed: "TikTok couldn't read the video's format (MP4 with H.264 works best)",
    duration_check_failed: "the video is too long or too short for this TikTok account",
    frame_rate_check_failed: "TikTok takes 23 to 60 frames a second",
    picture_size_check_failed: "TikTok takes 360 to 4,096 pixels on each side",
    spam_risk_too_many_posts: "the account reached TikTok's own limit of posts for today",
    spam_risk_user_banned_from_posting: "TikTok doesn't let this account post right now",
    spam_risk_text: "TikTok refused the caption",
    spam_risk: "TikTok refused the post",
    internal: "TikTok had a problem on its side",
    auth_removed: "the founder removed our access in TikTok"
  };
  return `TikTok didn't publish the video: ${why[reason] || "it failed at TikTok"}. Approve again to retry.`;
}

/** Post the card's video on TikTok: creator info, the founder's settings
 *  checked against it, the upload in chunks, then the status until it is
 *  published (or still processing after about 25 seconds: the publish id and a note). */
async function postTikTok(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: DocLookup, retried = false): Promise<Posted> {
  const missing = tiktokMissing(payload);
  if (missing) return { error: missing };
  const t = tiktokSettingsOf(payload.tiktok);
  const level = t.privacy_level!;
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const ci = await creatorInfo(token);
  if ("error" in ci) {
    if (ci.status === 401 && ci.code === "access_token_invalid") {
      if (!retried && row.refresh_enc) return postTikTok(env, row, text, payload, docs, true);
      await markReconnect(env.DB, row);
      return { error: reconnectLine("tiktok") };
    }
    return { error: ci.error };
  }
  const label = (p: TikTokPrivacy) => TIKTOK_PRIVACY_LABEL[p];
  if (!ci.privacy.includes(level)) {
    return {
      error: `This TikTok account offers ${ci.privacy.map((p) => `${p} (${label(p)})`).join(", ") || "no audience right now"}, not ${level}: the founder picks one (decideApproval tiktok.privacy_level), then approves again.`
    };
  }
  const video = await openMedia(env, usedIn(row), String(payload.video), docs);
  if ("error" in video) return video;
  if (!isVideoType(video.type)) return { error: "TikTok takes MP4, MOV or WebM videos: payload.video is another kind of file." };
  const seconds = video.type === WEBM ? null : (await mp4Details(video.read, video.size).catch(() => null))?.seconds;
  if (ci.maxSeconds && seconds && seconds > ci.maxSeconds + 0.5) {
    return { error: `The video is ${Math.round(seconds)} seconds; this TikTok account posts up to ${ci.maxSeconds}. Use a shorter video, then approve again.` };
  }
  const { chunkSize, count } = tiktokChunks(video.size);
  const init = await call(TIKTOK.init, {
    method: "POST",
    headers: tiktokJson(token),
    body: JSON.stringify({
      post_info: {
        title: text,
        privacy_level: level,
        // On only where the founder turned it on and the account allows it
        disable_comment: !t.allow_comment || ci.commentDisabled,
        disable_duet: !t.allow_duet || ci.duetDisabled,
        disable_stitch: !t.allow_stitch || ci.stitchDisabled,
        brand_content_toggle: t.brand_content,
        brand_organic_toggle: t.brand_organic,
        ...(t.is_aigc ? { is_aigc: true } : {})
      },
      source_info: { source: "FILE_UPLOAD", video_size: video.size, chunk_size: chunkSize, total_chunk_count: count }
    })
  });
  const initCode = tiktokCode(init);
  if (init.status === 401 && initCode === "access_token_invalid") {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("tiktok") };
  }
  const publishId = init.json?.data?.publish_id;
  const uploadUrl = String(init.json?.data?.upload_url || "");
  let uploadHost = "";
  try {
    const u = new URL(uploadUrl);
    if (u.protocol === "https:" && !u.port && /(^|\.)tiktokapis\.com$/.test(u.hostname)) uploadHost = u.hostname;
  } catch {}
  if (init.status !== 200 || initCode !== "ok" || typeof publishId !== "string" || !/^[A-Za-z0-9_.~:-]{1,64}$/.test(publishId) || !uploadHost) {
    console.log("tiktok init failed", init.status, initCode);
    return { error: tiktokRefused(initCode, init.status === 200 ? 0 : init.status) };
  }
  // The chunks, in order (Content-Range per chunk; the last one takes the rest)
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? video.size - 1 : start + chunkSize - 1;
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await video.read(start, end - start + 1);
    } catch (e) {
      return { error: e instanceof FilesError ? e.message : "The video couldn't be read. Approve again to retry." };
    }
    if (bytes.byteLength !== end - start + 1) return { error: "The video changed while it was sent. Approve again to retry." };
    let put: Answer = { status: 0, json: null, text: "", headers: null };
    for (let attempt = 0; attempt < 2 && (put.status === 0 || put.status >= 500); attempt++) {
      put = await call(uploadUrl, { method: "PUT", headers: { "Content-Type": video.type, "Content-Range": `bytes ${start}-${end}/${video.size}` }, body: bytes }, 120_000);
    }
    const expected = i === count - 1 ? [200, 201] : [206];
    if (!expected.includes(put.status)) {
      console.log("tiktok upload failed", put.status, i, count);
      return { error: `TikTok didn't take the video (${put.status || "no answer"}). Approve again to retry.` };
    }
  }
  // Published, failed, or still processing after the checks
  const handle = ci.username;
  const profile = handle ? `https://www.tiktok.com/@${handle}` : "https://www.tiktok.com/";
  const later = "it may take a few minutes to process and show on the profile";
  for (const ms of tiktokTiming.pollMs) {
    await sleep(ms);
    const s = await call(TIKTOK.status, { method: "POST", headers: tiktokJson(token), body: JSON.stringify({ publish_id: publishId }) });
    if (s.status !== 200 || tiktokCode(s) !== "ok") continue;
    const status = String(s.json?.data?.status || "");
    if (status === "FAILED") {
      const reason = String(s.json?.data?.fail_reason || "");
      if (reason === "auth_removed") await markReconnect(env.DB, row);
      return { error: tiktokFailed(reason) };
    }
    if (status === "PUBLISH_COMPLETE") {
      // The post's id is an int64: read from the text, not the parsed JSON
      const postId = s.text.match(/"publicaly_available_post_id"\s*:\s*\[\s*"?(\d{1,25})/)?.[1];
      if (postId && handle) return { url: `https://www.tiktok.com/@${handle}/video/${postId}`, id: publishId };
      return { url: profile, id: publishId, note: level === "SELF_ONLY" ? `private: only the account sees it; ${later}` : `TikTok is checking it; ${later}` };
    }
  }
  return { url: profile, id: publishId, note: `TikTok is still processing it (publish id ${publishId}); ${later}` };
}

// TikTok's caption: 2,200 UTF-16 units
const tiktokTooLong = (text: string) => tooLongLine(NETWORK_LABEL.tiktok, text.length, 2200, "characters");

/** TikTok's own: 4 GB, from 3 seconds; 500 MB here, because it goes with the
 *  post itself and an alarm ends after 15 minutes (a larger one is made smaller). The longest is the account's, asked
 *  right before posting (creatorInfo) */
const TIKTOK_LIMITS: VideoLimits = { types: [MP4, MOV, WEBM], maxBytes: 500_000_000, minSeconds: 3 };

export const tiktokPost: PostAdapter = {
  network: "tiktok",
  problem: async (c) => tiktokTooLong(c.text) || tiktokMissing(c.payload),
  ready: tiktokMissing,
  video: { limits: () => TIKTOK_LIMITS },
  publish: (env, row, text, payload, docs) => postTikTok(env, row, text, payload, docs),
  tooLong: tiktokTooLong
};
