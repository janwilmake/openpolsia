// TikTok posting (social.ts has its sign-in and tokens): the card's video
// (a company file) with the founder's settings, checked against TikTok's
// creator info right before, sent in chunks, then its status until it is
// published. Its adapter: post-adapters.ts.
import { TIKTOK_PRIVACY_LABEL, tiktokMissing, tiktokSettingsOf, type TikTokPrivacy } from "../../platform/cards";
import { FilesError, ScopedFiles, parseFilesTarget } from "../files/files";
import { companyTier } from "../../platform/plan";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import { NETWORK_LABEL, TIKTOK, TIKTOK_HANDLE, accessToken, call, cleanName, markReconnect, reconnectLine, refused, type AccountRow, type Answer, type Posted } from "./social";
import { tooLongLine, type PostAdapter } from "./post-adapters";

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

/** The video formats TikTok takes, by content type or extension */
const TIKTOK_VIDEO: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" };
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


interface Video {
  size: number;
  type: string;
  seconds: number | null;
  read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
}

/** The card's video: a company file (or an app's, apps/<app>/<env>/...). */
async function tiktokVideo(env: Env, companyId: string, path: string): Promise<Video | { error: string }> {
  const t = parseFilesTarget("/" + path.split("/").map(encodeURIComponent).join("/"));
  if ("error" in t || t.folder) return { error: "payload.video isn't a file's path (listFiles gives them, e.g. videos/launch.mp4)." };
  if (!env.FILES) return { error: "Files aren't available right now. Approve again later." };
  const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: await companyTier(env, companyId), scope: t.scope });
  try {
    const info = await files.head(t.path);
    if (!info) return { error: `There is no file ${path} (listFiles shows the company's files).` };
    const ext = (t.path.match(/\.([a-z0-9]{2,5})$/i)?.[1] || "").toLowerCase();
    const type = Object.values(TIKTOK_VIDEO).includes(info.contentType) ? info.contentType : TIKTOK_VIDEO[ext];
    if (!type) return { error: "TikTok takes MP4, MOV or WebM videos: payload.video is another kind of file." };
    if (!info.size) return { error: "The video is empty." };
    const read = async (offset: number, length: number) => {
      const f = await files.get(t.path, { range: { offset, length } });
      if (!f) throw new FilesError(404, `The file ${path} is gone.`);
      return new Uint8Array(await new Response(f.body).arrayBuffer());
    };
    const seconds = type === "video/webm" ? null : await mp4Seconds(read, info.size).catch(() => null);
    return { size: info.size, type, seconds, read };
  } catch (e) {
    if (e instanceof FilesError) return { error: e.message };
    throw e;
  }
}

/** An MP4 or MOV's length in seconds (its movie header), or null: the
 *  top-level boxes are walked with small range reads, to the moov box. */
export async function mp4Seconds(read: (offset: number, length: number) => Promise<Uint8Array>, size: number): Promise<number | null> {
  let off = 0;
  for (let i = 0; i < 32 && off + 8 <= size; i++) {
    const h = await read(off, Math.min(16, size - off));
    const box = boxAt(h, 0, size - off);
    if (!box) return null;
    if (box.type === "moov") {
      const m = await read(off + box.head, Math.min(box.len - box.head, 4 * MB));
      for (let p = 0, j = 0; p + 8 <= m.byteLength && j < 64; j++) {
        const b = boxAt(m, p, m.byteLength - p);
        if (!b) return null;
        if (b.type === "mvhd") {
          const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
          const s = p + b.head;
          const [scale, dur] = m[s] === 1 ? (s + 32 <= m.byteLength ? [v.getUint32(s + 20), Number(v.getBigUint64(s + 24))] : [0, 0]) : s + 20 <= m.byteLength ? [v.getUint32(s + 12), v.getUint32(s + 16)] : [0, 0];
          return scale ? dur / scale : null;
        }
        p += b.len;
      }
      return null;
    }
    off += box.len;
  }
  return null;
}
/** An ISO box header at p: its type, whole length and header length. */
function boxAt(b: Uint8Array, p: number, rest: number): { type: string; len: number; head: number } | null {
  if (p + 8 > b.byteLength) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let len = v.getUint32(p);
  let head = 8;
  if (len === 1) {
    if (p + 16 > b.byteLength) return null;
    len = Number(v.getBigUint64(p + 8));
    head = 16;
  } else if (len === 0) len = rest;
  if (len < head) return null;
  return { type: String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]), len, head };
}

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
async function postTikTok(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, retried = false): Promise<Posted> {
  const missing = tiktokMissing(payload);
  if (missing) return { error: missing };
  const t = tiktokSettingsOf(payload.tiktok);
  const level = t.privacy_level!;
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const ci = await creatorInfo(token);
  if ("error" in ci) {
    if (ci.status === 401 && ci.code === "access_token_invalid") {
      if (!retried && row.refresh_enc) return postTikTok(env, row, text, payload, true);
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
  const video = await tiktokVideo(env, usedIn(row), String(payload.video));
  if ("error" in video) return video;
  if (ci.maxSeconds && video.seconds && video.seconds > ci.maxSeconds + 0.5) {
    return { error: `The video is ${Math.round(video.seconds)} seconds; this TikTok account posts up to ${ci.maxSeconds}. Use a shorter video, then approve again.` };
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
      put = await call(uploadUrl, { method: "PUT", headers: { "Content-Type": video.type, "Content-Range": `bytes ${start}-${end}/${video.size}` }, body: bytes });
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

export const tiktokPost: PostAdapter = {
  network: "tiktok",
  problem: async (c) => tiktokTooLong(c.text) || tiktokMissing(c.payload),
  ready: tiktokMissing,
  publish: (env, row, text, payload) => postTikTok(env, row, text, payload),
  tooLong: tiktokTooLong
};
