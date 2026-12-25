// YouTube for first-party social posting (social-more.ts registers it):
// a video from the company's files uploaded to the founder's channel.
// Google's OAuth 2.0 for web server apps and the YouTube Data API v3
// (developers.google.com/youtube/v3/guides/uploading_a_video,
// /youtube/v3/guides/using_resumable_upload_protocol):
//
// - Sign-in: Google's own client for YouTube (YOUTUBE_CLIENT_ID and
//   YOUTUBE_CLIENT_SECRET; may be the sign-in client's values once that
//   client has the YouTube redirect URIs and its project the YouTube Data
//   API), offline access (a refresh token), PKCE S256. Scopes youtube.upload
//   and youtube.readonly (the channel's id and name). A sign-in that unticks
//   uploading stores nothing.
// - Posting (only on the founder's approval): a resumable upload, the file
//   sent from R2 in 8 MB parts (multiples of 256 KB, as Google requires),
//   each part's 308 answer saying how far it got; the video's title,
//   description (the card's text, links with ?ref=youtube; the title:
//   youtube.title, payload.title or the text's first line) and the
//   founder's privacyStatus (post-settings.ts: no default). A vertical
//   video under a minute gets #Shorts and its link is a Short's.
// - Google's audit: an API project that YouTube hasn't audited gets every
//   upload locked private, whatever was asked. The answer says so (the
//   video's status differs from what was asked), in our words.
// - YouTube's quota: uploads count in the project's Video Uploads bucket
//   (100 a day by default): the platform cap youtube_upload (caps.ts).
// - Revoking at Google ends the whole grant of that Google account to our
//   client: a token is revoked only once no company here keeps that
//   channel (owner_id), the same channel connected again keeps it.
import { open } from "../../platform/secrets";
import { b64url, sha256 } from "../../platform/encode";
import { FilesError } from "../files/files";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import type { DocLookup } from "./social-meta";
import { youtubeSettingsOf } from "./post-settings";
import { reserveDailyCap } from "../../platform/caps";
import { MOV, MP4, WEBM, sentVideo, type SendContext, type SendStep, type VideoRoute } from "./video-types";
import { call, cleanName, form, markReconnect, openMedia, reconnectLine, refused, tokensOf, type FileParts, type Posted } from "./social-http";

export const YOUTUBE_API = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  channels: "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
  upload: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status"
};
export const YOUTUBE_SCOPES = "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly";
const UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
const MB = 1024 * 1024;
/** Parts of 8 MB (Google: a multiple of 256 KB; the last may be smaller) */
export const YOUTUBE_CHUNK_BYTES = 8 * MB;
/** Above this a video goes ahead of the post, all but its last part (the
 *  whole file there: it is published); a smaller one goes with the post */
const YOUTUBE_AHEAD_BYTES = 64 * MB;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const HANDLE = /^[A-Za-z0-9._-]{3,30}$/;
const LABEL = "YouTube";

const keys = (env: Partial<Env> | undefined) => (env?.YOUTUBE_CLIENT_ID && env?.YOUTUBE_CLIENT_SECRET ? { id: env.YOUTUBE_CLIENT_ID, secret: env.YOUTUBE_CLIENT_SECRET } : null);
export const youtubeAvailable = (env: Partial<Env> | undefined) => !!keys(env);

export async function youtubeAuthorizeUrl(env: Env, redirectUri: string, state: string, verifier: string): Promise<string> {
  const q = new URLSearchParams({
    client_id: keys(env)!.id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: YOUTUBE_SCOPES,
    state,
    // A refresh token every time (offline), and the account picker (the founder picks the channel's account)
    access_type: "offline",
    prompt: "consent select_account",
    code_challenge: b64url(await sha256(verifier)),
    code_challenge_method: "S256"
  });
  return `${YOUTUBE_API.authorize}?${q}`;
}

/** The code for tokens, the upload permission checked, the channel. */
export async function youtubeSignIn(env: Env, code: string, redirectUri: string, verifier: string | null): Promise<{ profile: Profile; tokens: Tokens } | { error: string }> {
  const k = keys(env)!;
  const r = await call(YOUTUBE_API.token, {
    method: "POST",
    ...form({ code, client_id: k.id, client_secret: k.secret, redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: verifier || "" })
  });
  const tokens = r.status === 200 ? tokensOf(r.json) : null;
  if (!tokens) {
    console.log("youtube token exchange failed", r.status);
    return { error: `YouTube didn't give a token (${r.status || "no answer"}).` };
  }
  // Google lets the founder untick a permission on its screen
  if (!String(tokens.scopes || "").split(/\s+/).includes(UPLOAD_SCOPE)) return { error: "Google's permission to upload videos was turned off on its screen: leave it on." };
  const me = await call(YOUTUBE_API.channels, { headers: { Authorization: `Bearer ${tokens.access}`, Accept: "application/json" } });
  const ch = Array.isArray(me.json?.items) ? me.json.items[0] : null;
  if (me.status === 200 && !ch) return { error: "This Google account has no YouTube channel: make one on youtube.com first, or pick the channel's account." };
  if (me.status !== 200 || typeof ch?.id !== "string" || !CHANNEL_ID.test(ch.id)) return { error: `YouTube didn't say which channel signed in (${me.status || "no answer"}).` };
  const custom = typeof ch.snippet?.customUrl === "string" ? ch.snippet.customUrl.replace(/^@/, "") : "";
  return { profile: { id: ch.id, handle: HANDLE.test(custom) ? custom : undefined, name: cleanName(ch.snippet?.title), ownerId: ch.id }, tokens };
}

export async function youtubeRefresh(env: Env, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  const k = keys(env)!;
  const r = await call(YOUTUBE_API.token, { method: "POST", ...form({ client_id: k.id, client_secret: k.secret, grant_type: "refresh_token", refresh_token: refresh }) });
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (t) return { ...t, refresh: t.refresh || refresh };
  console.log("youtube token refresh failed", r.status);
  return { error: `YouTube didn't renew the connection (${r.status || "no answer"}).`, reconnect: r.status === 400 || r.status === 401 || r.json?.error === "invalid_grant" };
}

/** Revoke at Google, only once no company here keeps this channel (the
 *  revoke ends the Google account's whole grant to our client). */
export async function revokeYouTube(env: Env, companyId: string, sealed: { token_enc: string; refresh_enc: string | null; owner_id?: string | null }): Promise<void> {
  const channel = sealed.owner_id;
  if (!channel || !CHANNEL_ID.test(channel)) return;
  // Not atomic: a company that connects this channel between this check and
  // the revoke loses its fresh grant too (best effort, as every revoke here;
  // its next post asks the founder to connect again)
  const still = await env.DB.prepare(`SELECT 1 AS x FROM social_account WHERE network = 'youtube' AND owner_id = ? LIMIT 1`).bind(channel).first();
  if (still) return;
  const secret = env.BETTER_AUTH_SECRET;
  const token =
    (sealed.refresh_enc ? await open(secret, companyId, "social:youtube:refresh", sealed.refresh_enc) : null) || (await open(secret, companyId, "social:youtube:token", sealed.token_enc));
  if (token) await call(YOUTUBE_API.revoke, { method: "POST", ...form({ token }) });
}

// ---------- The video ----------

/** An MP4 or MOV's length (seconds) and picture size (the first video
 *  track's tkhd, as shown: a phone's portrait video stored landscape with a
 *  quarter turn is portrait), walked with small range reads; nulls when unknown. */
export async function mp4Info(read: (offset: number, length: number) => Promise<Uint8Array>, size: number): Promise<{ seconds: number | null; width: number | null; height: number | null }> {
  const { seconds, width, height } = await mp4Details(read, size);
  return { seconds, width, height };
}

export interface Mp4Details {
  seconds: number | null;
  width: number | null;
  height: number | null;
  /** The video track's sample entry: avc1 or avc3 is H.264, hvc1 or hev1 HEVC */
  codec: string | null;
}
/** mp4Info, and the video track's codec. */
export async function mp4Details(read: (offset: number, length: number) => Promise<Uint8Array>, size: number): Promise<Mp4Details> {
  const out: Mp4Details = { seconds: null, width: null, height: null, codec: null };
  let off = 0;
  for (let i = 0; i < 32 && off + 8 <= size; i++) {
    const h = await read(off, Math.min(16, size - off));
    const box = boxAt(h, 0, size - off);
    if (!box) return out;
    if (box.type === "moov") {
      const m = await read(off + box.head, Math.min(box.len - box.head, 4 * MB));
      walk(m, 0, m.byteLength, out, null);
      return out;
    }
    off += box.len;
  }
  return out;
}
/** One track's picture size and codec, while its boxes are walked */
type Track = { width: number | null; height: number | null; codec: string | null };
const TRACK_BOXES = ["mdia", "minf", "stbl"];
function walk(m: Uint8Array, from: number, to: number, out: Mp4Details, track: Track | null): void {
  const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
  for (let p = from, j = 0; p + 8 <= to && j < 64; j++) {
    const b = boxAt(m, p, to - p);
    if (!b || p + b.len > to + 0) return;
    const s = p + b.head;
    if (b.type === "mvhd" && !track && out.seconds === null) {
      const [scale, dur] = m[s] === 1 ? (s + 32 <= to ? [v.getUint32(s + 20), Number(v.getBigUint64(s + 24))] : [0, 0]) : s + 20 <= to ? [v.getUint32(s + 12), v.getUint32(s + 16)] : [0, 0];
      out.seconds = scale ? dur / scale : null;
    } else if (b.type === "trak" && !track) {
      const t: Track = { width: null, height: null, codec: null };
      walk(m, s, p + b.len, out, t);
      // The first track with a picture (an audio track has none)
      if (t.width && out.width === null) Object.assign(out, t);
    } else if (track && TRACK_BOXES.includes(b.type)) {
      walk(m, s, p + b.len, out, track);
    } else if (track && b.type === "tkhd") {
      // Width and height: the box's last 8 bytes, 16.16 fixed point (0 for an audio track);
      // before them the 3x3 matrix (9 x 4 bytes): a quarter turn has a = d = 0, b and c not
      const end = p + b.len;
      if (end - 44 >= s) {
        const w = v.getUint32(end - 8) / 65536;
        const hgt = v.getUint32(end - 4) / 65536;
        const mx = end - 44;
        const turned = v.getInt32(mx) === 0 && v.getInt32(mx + 16) === 0 && v.getInt32(mx + 4) !== 0 && v.getInt32(mx + 12) !== 0;
        if (w > 0 && hgt > 0) {
          track.width = Math.round(turned ? hgt : w);
          track.height = Math.round(turned ? w : hgt);
        }
      }
    } else if (track && b.type === "stsd" && s + 16 <= p + b.len) {
      // Version and flags, the entry count, then the first sample entry: its size and type
      track.codec = String.fromCharCode(m[s + 12], m[s + 13], m[s + 14], m[s + 15]);
    }
    p += b.len;
  }
}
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

// ---------- Posting ----------

/** The video's title: youtube.title, payload.title, else the text's first line. */
export function youtubeTitle(text: string, payload: Record<string, unknown>): string {
  const y = youtubeSettingsOf(payload.youtube);
  return (y.title || (typeof payload.title === "string" && payload.title.trim()) || text.split("\n")[0] || "").trim();
}

/** Why the card can't go on YouTube as it is (title, description), or null. */
export function youtubeTooLong(text: string, payload: Record<string, unknown>): string | null {
  const title = youtubeTitle(text, payload);
  if (!title) return "YouTube needs a title: youtube.title (decideApproval), or payload.title.";
  if ([...title].length > 100) return `YouTube's title takes 100 characters, this one has ${[...title].length}: shorten youtube.title (decideApproval) and approve again.`;
  if (/[<>]/.test(title + text)) return "YouTube refuses < and > in a title or description: take them out of the text (decideApproval text) and approve again.";
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > 5000) return `Too long for YouTube's description: ${bytes} of 5000 bytes. Shorten the text (decideApproval text) and approve again.`;
  return null;
}

/** YouTube's reason for a refusal (its own enum), or "". */
function reasonOf(json: any): string {
  const r = json?.error?.errors?.[0]?.reason;
  return typeof r === "string" && /^[A-Za-z]{1,60}$/.test(r) ? r : "";
}
function youtubeRefused(reason: string, status: number): string {
  switch (reason) {
    case "quotaExceeded":
    case "rateLimitExceeded":
      return "YouTube's daily upload quota for our app is used up. Approve again tomorrow.";
    case "uploadLimitExceeded":
      return "This YouTube channel reached its own upload limit for now. Approve again tomorrow.";
    case "youtubeSignupRequired":
      return "This Google account has no YouTube channel: the founder makes one on youtube.com, connects again (connectSocial), then approves again.";
    case "invalidTitle":
      return "YouTube refused the title: check youtube.title and approve again.";
    case "invalidDescription":
      return "YouTube refused the description: check the text and approve again.";
    case "forbiddenPrivacySetting":
    case "invalidVideoMetadata":
      return "YouTube refused the post's settings: check youtube.privacyStatus and approve again.";
  }
  return refused(LABEL, status);
}
const REJECTED: Record<string, string> = {
  duplicate: "it is a duplicate of a video on this channel",
  length: "it is too long for this channel (unverified channels: 15 minutes)",
  copyright: "of a copyright claim",
  inappropriate: "of its content",
  tooSmall: "the file is too small",
  uploaderAccountSuspended: "the channel is suspended",
  termsOfUse: "of YouTube's terms"
};

/** The video as YouTube gets it with the file: its title, description and
 *  who can see it (short: a Short, vertical and under a minute) */
function videoMeta(text: string, payload: Record<string, unknown>, info: Pick<Mp4Details, "seconds" | "width" | "height">): { short: boolean; body: string } {
  const y = youtubeSettingsOf(payload.youtube);
  const short = !!(info.width && info.height && info.height > info.width && info.seconds !== null && info.seconds <= 60);
  const title = youtubeTitle(text, payload);
  const description = short && !/#shorts\b/i.test(title + " " + text) ? `${text}\n\n#Shorts` : text;
  return {
    short,
    body: JSON.stringify({
      snippet: { title, description, categoryId: "22" },
      status: { privacyStatus: y.privacyStatus, ...(y.madeForKids !== undefined ? { selfDeclaredMadeForKids: y.madeForKids } : {}) }
    })
  };
}

type Token = (force?: boolean) => Promise<string | { error: string }>;

/** A resumable upload started: its address (Google's upload host only) */
async function startUpload(env: Env, row: AccountRow, token: Token, video: FileParts, body: string): Promise<{ session: string } | { error: string; retry?: boolean }> {
  const start = (t: string) =>
    call(YOUTUBE_API.upload, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${t}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(video.size),
        "X-Upload-Content-Type": video.type
      },
      body
    });
  let access = await token();
  if (typeof access !== "string") return access;
  let init = await start(access);
  if (init.status === 401) {
    access = await token(true);
    if (typeof access !== "string") return access;
    init = await start(access);
    if (init.status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(LABEL) };
    }
  }
  try {
    const u = new URL(init.headers?.get("location") || "");
    if (init.status === 200 && u.protocol === "https:" && !u.port && u.hostname === "www.googleapis.com" && u.pathname.startsWith("/upload/youtube/v3/videos")) return { session: u.toString() };
  } catch {}
  console.log("youtube upload start failed", init.status, reasonOf(init.json));
  return { error: youtubeRefused(reasonOf(init.json), init.status === 200 ? 0 : init.status), retry: init.status === 0 || init.status >= 500 };
}

/** One step of a big video's way to YouTube: its parts but the last, which
 *  publishYouTube sends. data: session, offset (what Google has). */
async function sendYouTubeVideo(c: SendContext): Promise<SendStep> {
  const { env, row, file } = c;
  const d = c.data as { reserved?: boolean; session?: string; offset?: number };
  if (!d.session) {
    // Its place in the day's uploads, once however often the start is tried
    if (!d.reserved) return (await reserveDailyCap(env.DB, "youtube_upload")) ? { data: { reserved: true } } : { error: YOUTUBE_PAUSED };
    const s = await startUpload(env, row, c.token, file, videoMeta(c.text, c.payload, file).body);
    return "error" in s ? s : { data: { session: s.session, offset: 0 } };
  }
  const access = await c.token();
  if (typeof access !== "string") return access;
  const last = lastPart(file.size);
  if ((d.offset ?? 0) >= last && !c.again) return { data: d, done: true };
  // After a failure: what Google has, asked first (bytes */size)
  const r = await putPart(d.session, access, file, d.offset ?? 0, c.again);
  if ("error" in r) return r;
  if ("json" in r) return { error: "YouTube ended the upload early. Check YouTube Studio before approving again." };
  return { data: { ...d, offset: r.offset }, part: r.offset / file.size, done: r.offset >= last };
}
export const YOUTUBE_PAUSED = "Uploading to YouTube is paused for today on our side (YouTube's daily quota for our app). Approve again tomorrow.";
/** YouTube's own: 256 GB and 12 hours (15 minutes on a channel that isn't
 *  verified, which its API doesn't tell); here a company file's most */
export const youtubeVideo = (): VideoRoute => ({ limits: () => ({ types: [MP4, MOV, WEBM], maxBytes: 5_000_000_000, maxSeconds: 12 * 3600 }), send: sendYouTubeVideo, sendOver: YOUTUBE_AHEAD_BYTES });

/** Upload the card's video (approval only): a resumable session (or the one
 *  the steps before filled), the file in parts, the video's link.
 *  token(force): social.ts's access token, renewed under the account guard. */
export async function publishYouTube(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, token: Token, docs?: DocLookup): Promise<Posted> {
  const y = youtubeSettingsOf(payload.youtube);
  if (!y.privacyStatus) return { error: 'YouTube needs the founder\'s choice of who can see it: decideApproval youtube.privacyStatus "public", "unlisted" or "private", then approve.' };
  const long = youtubeTooLong(text, payload);
  if (long) return { error: long };
  const video = await openMedia(env, usedIn(row), String(payload.video || ""), docs);
  if ("error" in video) return { error: `payload.video: ${video.error}` };
  const info = video.type === WEBM ? { seconds: null, width: null, height: null } : await mp4Details(video.read, video.size).catch(() => ({ seconds: null, width: null, height: null }));
  const { short, body } = videoMeta(text, payload, info);
  const sent = sentVideo(payload) as { session?: string; offset?: number } | null;
  const up = sent?.session ? { session: sent.session } : await startUpload(env, row, token, video, body);
  if ("error" in up) return { error: up.error };
  const access = await token();
  if (typeof access !== "string") return access;
  const done = await sendParts(up.session, access, video, sent?.session ? (sent.offset ?? 0) : 0);
  if ("error" in done) return { error: done.error };
  const v = done.json;
  const id = String(v?.id || "");
  if (!VIDEO_ID.test(id)) return { error: "YouTube didn't say which video it made. Check YouTube Studio before approving again." };
  const upload = String(v?.status?.uploadStatus || "");
  if (upload === "rejected" || upload === "failed") {
    const why = REJECTED[String(v?.status?.rejectionReason || "")] || (upload === "failed" ? "processing failed" : "YouTube rejected it");
    return { error: `YouTube didn't take the video: ${why}.` };
  }
  const url = short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`;
  const got = String(v?.status?.privacyStatus || "");
  if (got && got !== y.privacyStatus && got === "private") {
    return {
      url,
      id,
      note: "YouTube locked it private: our Google API project isn't audited by YouTube yet, so its uploads stay private until it is (the founder can't make it public meanwhile)"
    };
  }
  return { url, id, ...(y.privacyStatus === "private" ? { note: "private: only the channel sees it" } : {}) };
}

/** Where the file's last part starts */
const lastPart = (size: number) => (Math.ceil(size / YOUTUBE_CHUNK_BYTES) - 1) * YOUTUBE_CHUNK_BYTES;

/** One part from offset (ask: none, only what Google has): how far Google
 *  has the file, or the video resource once it has all of it. */
async function putPart(session: string, access: string, video: FileParts, offset: number, ask = false): Promise<{ offset: number } | { json: any } | { error: string; retry?: boolean }> {
  const end = Math.min(offset + YOUTUBE_CHUNK_BYTES, video.size) - 1;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  if (!ask) {
    try {
      bytes = await video.read(offset, end - offset + 1);
    } catch (e) {
      return { error: e instanceof FilesError ? e.message : "The video couldn't be read. Approve again to retry." };
    }
    if (bytes.byteLength !== end - offset + 1) return { error: "The video changed while it was sent. Approve again to retry." };
  }
  const put = await call(session, { method: "PUT", headers: { Authorization: `Bearer ${access}`, "Content-Type": video.type, "Content-Range": ask ? `bytes */${video.size}` : `bytes ${offset}-${end}/${video.size}` }, ...(bytes ? { body: bytes } : {}) }, 120_000);
  if (put.status === 200 || put.status === 201) return { json: put.json };
  if (put.status !== 308) {
    console.log("youtube upload failed", put.status, reasonOf(put.json));
    return { error: put.status === 404 || put.status === 410 ? "YouTube dropped the upload. Approve again to retry." : youtubeRefused(reasonOf(put.json), put.status), retry: put.status === 0 || put.status >= 500 };
  }
  // Range: bytes=0-N (what Google has); none: nothing yet
  const m = /^bytes=0-(\d+)$/.exec(put.headers?.get("range") || "");
  return { offset: m ? Number(m[1]) + 1 : 0 };
}

/** The file in parts to the session; each part's 308 says how far Google
 *  has it (the next part starts there). The video resource at the end. */
async function sendParts(session: string, access: string, video: FileParts, from: number): Promise<{ json: any } | { error: string }> {
  let offset = from;
  let failed = false;
  for (let guard = 0; guard < Math.ceil(video.size / YOUTUBE_CHUNK_BYTES) + 8; guard++) {
    const r = await putPart(session, access, video, offset);
    if ("json" in r) return r;
    if ("error" in r) {
      if (!r.retry || failed) return { error: r.error };
      failed = true;
      continue;
    }
    failed = false;
    if (r.offset === 0 && guard > 0) return { error: "YouTube didn't keep the upload. Approve again to retry." };
    offset = r.offset;
    if (offset >= video.size) break;
  }
  return { error: "YouTube didn't finish the upload. Check YouTube Studio before approving again." };
}

/** What listSocialAccounts shows of the channel. */
export function youtubeProfileOf(row: Pick<AccountRow, "handle" | "account_id">): { handle: string | null; profileUrl: string | null } {
  const handle = row.handle && HANDLE.test(row.handle) ? row.handle : null;
  if (handle) return { handle, profileUrl: `https://www.youtube.com/@${handle}` };
  return { handle: null, profileUrl: CHANNEL_ID.test(row.account_id) ? `https://www.youtube.com/channel/${row.account_id}` : null };
}
