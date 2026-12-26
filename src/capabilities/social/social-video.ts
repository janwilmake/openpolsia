// A post's video, on every network that takes one. Each network's adapter
// (post-adapters.ts) says what it takes (video.limits: types, size, length,
// the account's own where they differ, e.g. X Premium) and, where it wants
// the file in parts before the post, how to send one part (video.send). The
// rest is the same for all of them and lives here:
//
// - planVideo, before a card is made and before it is approved: does the
//   video go as it is, must it be made smaller first (video-press.ts, the
//   length stays), or can't it go there at all, and why.
// - videoStep, from the company's alarm (cards.ts stepUploads): one small
//   step of one channel's video, its state saved after each, so a restart
//   goes on where it was. The post goes out once every channel is done.
//
// The state (VideoState) holds upload addresses the networks give, which
// are secrets: it is kept in the company's own table (cards.ts POST_UPLOAD_SQL),
// never on the card, which agents read.
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { FilesError } from "../files/files";
import { approvedMedia } from "./approved-media";
import type { PostAdapter } from "./post-adapters";
import type { AccountRow } from "./social";
import { isVideoType, mediaOf, openMedia } from "./social-http";
import type { DocLookup } from "./social-meta";
import { mp4Details, type Mp4Details } from "./social-youtube";
import { WEBM, type VideoFile, type VideoLimits, type VideoState } from "./video-types";
import { pressAvailable, pressFor, pressPlan, tooLongToPress } from "./video-press";

/** The biggest file the compressor makes, whatever the network takes */
const PRESS_MAX_BYTES = 2_000_000_000;
/** Above this a post never waits in the founder's approval: it goes from the alarm */
export const BACKGROUND_BYTES = 64 * 1024 * 1024;
/** An upload that isn't there after this long has failed */
export const UPLOAD_MAX_MS = 12 * 3600_000;
const MAX_TRIES = 12;
/** The account isn't found, or is another one: looked at this often before it counts (a read can fail) */
const ACCOUNT_TRIES = 3;
/** Videos compressed per company and UTC day (all companies: caps.ts video_press) */
export const PRESS_PER_DAY = 20;

const minutes = (s: number) => (s < 90 ? `${Math.round(s)} seconds` : `${Math.round(s / 6) / 10} minutes`);
const size = (n: number) => (n >= 1e9 ? `${Math.round(n / 1e8) / 10} GB` : `${Math.round(n / 1e6)} MB`);

const OWN_FIELD = ["youtube", "tiktok"];
/** The card as one network gets it: its video is payload.media's or
 *  payload.video, whichever the card has (YouTube and TikTok read video). */
export function payloadFor(net: Pick<PostAdapter, "network" | "video">, payload: Record<string, unknown>): Record<string, unknown> {
  if (!net.video || OWN_FIELD.includes(net.network) || !payload.video || mediaOf(payload).length) return payload;
  return { ...payload, media: [String(payload.video)] };
}
/** The one file that may be this network's video, or null */
export const videoPath = (net: PostAdapter, payload: Record<string, unknown>): string | null => {
  if (!net.video) return null;
  if (OWN_FIELD.includes(net.network)) return payload.video ? String(payload.video) : null;
  const media = mediaOf(payloadFor(net, payload));
  return media.length === 1 ? media[0] : null;
};

/** A video opened, with its length, picture size and codec where the file says them */
async function openVideo(env: Env, companyId: string, path: string, docs?: DocLookup): Promise<VideoFile | { error: string } | null> {
  const f = await openMedia(env, companyId, path, docs);
  if ("error" in f) return f;
  if (!isVideoType(f.type)) return null;
  const none: Mp4Details = { seconds: null, width: null, height: null, codec: null };
  return { ...f, ...(f.type === WEBM ? none : await mp4Details(f.read, f.size).catch(() => none)) };
}

export type VideoPlan = { path: string; file: VideoFile; limits: VideoLimits; press: boolean } | { error: string } | null;

/** How the card's video goes to this account: as it is, or compressed
 *  first (press), or not at all (error). Null: no video for this network. */
export async function planVideo(env: Env, companyId: string, row: AccountRow, net: PostAdapter, label: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<VideoPlan> {
  const path = videoPath(net, payload);
  if (!path) return null;
  const file = await openVideo(env, companyId, path, docs);
  if (!file || "error" in file) return file && { error: file.error };
  const limits = await net.video!.limits(env, row);
  const { seconds } = file;
  if (seconds && limits.maxSeconds && seconds > limits.maxSeconds + 0.5) return { error: `${file.name} is ${minutes(seconds)}: ${label} takes videos up to ${minutes(limits.maxSeconds)}${limits.note || ""}. Use a shorter video, or leave ${net.network} out of channels.` };
  if (seconds && limits.minSeconds && seconds < limits.minSeconds) return { error: `${file.name} is ${minutes(seconds)}: ${label} takes videos from ${minutes(limits.minSeconds)}.` };
  const big = file.size > limits.maxBytes;
  const type = !limits.types.includes(file.type);
  const codec = !!file.codec && !!limits.codecs && !limits.codecs.includes(file.codec);
  if (!big && !type && !codec) return { path, file, limits, press: false };
  if (!pressAvailable(env)) {
    // Another codec alone: tried as it is
    if (!big && !type) return { path, file, limits, press: false };
    return { error: big ? `${file.name} is ${size(file.size)}: ${label} takes videos up to ${size(limits.maxBytes)}${limits.note || ""}. Use a smaller video.` : `${file.name} (${file.type}): ${label} takes ${limits.types.map((t) => t.split("/")[1].replace("quicktime", "mov").toUpperCase()).join(", ")} videos.` };
  }
  const max = Math.min(limits.maxBytes, PRESS_MAX_BYTES);
  if (seconds && !pressPlan(seconds, max)) return { error: `${label}: ${tooLongToPress(seconds, max)}` };
  return { path, file, limits, press: true };
}

/** Where the video starts when the card is approved; null: nothing to do
 *  before the post (it goes with it). */
export function startVideo(plan: VideoPlan, net: PostAdapter, account: string): VideoState | null {
  if (!plan || "error" in plan) return null;
  const sends = !!net.video!.send && plan.file.size > (net.video!.sendOver ?? 0);
  if (!plan.press && !sends && plan.file.size <= BACKGROUND_BYTES) return null;
  return {
    phase: plan.press ? "press" : sends ? "send" : "ok",
    path: plan.path,
    account,
    max: Math.min(plan.limits.maxBytes, PRESS_MAX_BYTES),
    ...(plan.limits.maxSeconds ? { maxSeconds: plan.limits.maxSeconds } : {}),
    tries: 0,
    part: 0,
    data: {}
  };
}

export interface StepContext {
  env: Env;
  companyId: string;
  row: AccountRow | null;
  net: PostAdapter;
  label: string;
  text: string;
  payload: Record<string, unknown>;
  /** payload._mediaHash: the version that was approved */
  approved: unknown;
  token(force?: boolean): Promise<string | { error: string }>;
  docs?: DocLookup;
}

/** One step of a channel's video: the new state, and when the next is (ms).
 *  Never throws: what broke on our side is tried again. */
export async function videoStep(c: StepContext, s: VideoState): Promise<{ state: VideoState; wait: number }> {
  try {
    return await step(c, s);
  } catch (e) {
    if (e instanceof FilesError) return { state: { ...s, phase: "bad", data: {}, error: e.message }, wait: 0 };
    console.error("video step failed", c.net.network, s.phase, String((e as Error)?.message || e).slice(0, 200));
    return again(s, `${c.label}: uploading the video didn't work on our side. Approve again to retry.`);
  }
}
/** The same step later, a while longer each time; MAX_TRIES in a row: failed */
function again(s: VideoState, error: string): { state: VideoState; wait: number } {
  const tries = s.tries + 1;
  return tries >= MAX_TRIES ? { state: { ...s, phase: "bad", data: {}, error }, wait: 0 } : { state: { ...s, tries }, wait: Math.min(300_000, 2_500 * 2 ** tries) };
}
async function step(c: StepContext, s: VideoState): Promise<{ state: VideoState; wait: number }> {
  const bad = (error: string) => ({ state: { ...s, phase: "bad" as const, data: {}, error }, wait: 0 });
  if (s.phase === "ok" || s.phase === "bad") return { state: s, wait: 0 };
  s = { ...s, began: s.began ?? Date.now() };
  if (Date.now() - s.began! > UPLOAD_MAX_MS) return bad(`${c.label} didn't take the video in ${UPLOAD_MAX_MS / 3600_000} hours. Approve again to retry.`);
  if (!c.row || c.row.account_id !== s.account) return (s.missed || 0) < ACCOUNT_TRIES ? { state: { ...s, missed: (s.missed || 0) + 1 }, wait: 5000 * 2 ** (s.missed || 0) } : bad(`The ${c.label} account it was approved for isn't the one connected now (changed or disconnected): check it, then approve again.`);
  if (s.missed) s = { ...s, missed: 0 };
  if (c.row.last_error === "reconnect") return bad(`The ${c.label} connection stopped working: the founder connects it again (connectSocial), then approves again.`);
  const m = await approvedMedia(c.env, c.companyId, [s.path], c.approved, c.docs, s.key ? { [s.path]: s.key } : undefined);
  if ("error" in m) return bad(m.error);

  if (s.phase === "press") {
    const etag = m.objects[0]?.httpEtag;
    if (!etag) return bad(`${s.path} can't be made smaller here: use a company file.`);
    const job = { companyId: c.companyId, key: m.objects[0].key, etag, size: m.objects[0].size, maxBytes: s.max };
    const press = await pressFor(c.env, job);
    if (!s.reserved) {
      if (!(await reserveDailyLimit(c.env.DB, `video_press:${c.companyId}`, PRESS_PER_DAY))) return bad(`${PRESS_PER_DAY} videos were made smaller today, the most a day (UTC). Approve again tomorrow, or use a smaller video.`);
      if (!(await reserveDailyCap(c.env.DB, "video_press"))) return bad("Making videos smaller is paused for today on our side. Approve again tomorrow, or use a smaller video.");
      return { state: { ...s, reserved: true }, wait: 0 };
    }
    const r = s.pressing ? await press.status() : await press.begin(job);
    if (r.state === "failed") return bad(r.error);
    if (r.state === "working") return { state: { ...s, pressing: true, tries: 0, part: r.part }, wait: 10_000 };
    if (s.maxSeconds && r.seconds > s.maxSeconds + 0.5) return bad(`The video is ${minutes(r.seconds)}: ${c.label} takes videos up to ${minutes(s.maxSeconds)}.`);
    return { state: { ...s, phase: c.net.video!.send ? "send" : "ok", key: r.key, width: r.width, height: r.height, tries: 0, part: 0, data: {} }, wait: 0 };
  }

  const file = await openVideo(m.env, c.companyId, s.path, m.docs);
  if (!file || "error" in file) return bad(file ? file.error : `${s.path} isn't a video.`);
  const r = await c.net.video!.send!({ env: c.env, row: c.row, file, text: c.text, payload: c.payload, token: c.token, again: s.tries > 0, data: s.data });
  if (!("error" in r)) {
    const width = file.width ?? s.width;
    const height = file.height ?? s.height;
    return { state: { ...s, phase: r.done ? "ok" : "send", data: r.data, part: r.done ? 1 : (r.part ?? s.part), tries: 0, ...(width && height ? { width, height } : {}) }, wait: r.done ? 0 : (r.wait ?? 0) };
  }
  if (await m.changed()) return bad("The video changed after you approved it. Approve again.");
  // The network couldn't read it: once more as a plain H.264 MP4
  if (r.press && !s.key && pressAvailable(c.env) && (!file.seconds || pressPlan(file.seconds, s.max))) return { state: { ...s, phase: "press", reserved: false, pressing: false, data: {}, part: 0, tries: 0 }, wait: 0 };
  return r.retry ? again(s, r.error) : bad(r.error);
}
