// What a network says about the videos it takes, and what sends one
// (social-video.ts plans, compresses and steps through it). Only types are
// imported here: the networks' modules use this while they load, and those
// import each other in a circle.
import type { Env } from "../../platform/types";
import type { AccountRow } from "./social";
import type { Answer, FileParts } from "./social-http";
import type { Mp4Details } from "./social-youtube";

export const MP4 = "video/mp4";
export const MOV = "video/quicktime";
export const WEBM = "video/webm";
/** An MP4's or MOV's codecs, as mp4Details reads them (social-youtube.ts) */
export const H264 = ["avc1", "avc3"];
/** A phone's own, on newer ones */
export const HEVC = ["hvc1", "hev1"];

/** The most for a network that takes the file in one request: Cloudflare
 *  sends at most 100 MiB in one from a Durable Object, streamed or not. A
 *  larger video is made smaller first. */
export const ONE_REQUEST_BYTES = 95_000_000;

export interface VideoLimits {
  types: string[];
  /** The picture's codecs it reads (Mp4Details.codec); without it: any */
  codecs?: string[];
  maxBytes: number;
  minSeconds?: number;
  maxSeconds?: number;
  /** After "takes videos up to 20 minutes", e.g. " without X Premium" */
  note?: string;
}

export type VideoFile = FileParts & Mp4Details;

export interface SendContext {
  env: Env;
  row: AccountRow;
  file: VideoFile;
  /** The account's token; true: renewed (the one before was refused) */
  token(force?: boolean): Promise<string | { error: string }>;
  /** The post as it goes out there (YouTube takes it with the file) */
  text: string;
  payload: Record<string, unknown>;
  /** The last step failed: what the network has is asked first */
  again: boolean;
  /** What this network's steps before kept ({} at the start) */
  data: Record<string, any>;
}
/** One step's outcome. done: the post can go out. retry: the same step
 *  again later. press: the network couldn't read the file: compress it */
export type SendStep = { data: Record<string, any>; part?: number; wait?: number; done?: boolean } | { error: string; retry?: boolean; press?: boolean };

export interface VideoRoute {
  limits(env: Env, row: AccountRow): VideoLimits | Promise<VideoLimits>;
  send?(c: SendContext): Promise<SendStep>;
  /** Sent ahead only above this size (YouTube: a small one goes with the post) */
  sendOver?: number;
}

/** What a channel's video is at now */
export interface VideoState {
  phase: "press" | "send" | "ok" | "bad";
  path: string;
  /** The account it is sent to: another one now, and it stops */
  account: string;
  /** This upload, of this approval (cards.ts setUploads) and this version of the file */
  run?: string;
  version?: string;
  /** For the compressor: the most bytes it may be, and seconds */
  max: number;
  maxSeconds?: number;
  /** Its place in the day's compressions is taken */
  reserved?: boolean;
  pressing?: boolean;
  /** The compressed copy, posted in the file's place */
  key?: string;
  width?: number;
  height?: number;
  began?: number;
  tries: number;
  /** Looks in a row that didn't find the account it was approved for */
  missed?: number;
  part: number;
  data: Record<string, any>;
  error?: string;
}

// ---------- For the networks' senders ----------

/** The card's video when it went ahead of the post, in the background: then
 *  a network may take longer to process it than an approval waits */
export const videoState = (payload: Record<string, unknown>): VideoState | null => (payload._video as VideoState | undefined) ?? null;
export const VIDEO_WAIT_MS = 5 * 60_000;
/** What the steps before the post kept (publish reads it), or null: none ran */
export const sentVideo = (payload: Record<string, unknown>): Record<string, any> | null => videoState(payload)?.data ?? null;

/** No answer, a limit or their trouble: the same step again later */
export const passing = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

/** One call with the account's token, renewed once when it is refused */
export async function withToken(c: SendContext, f: (token: string) => Promise<Answer>): Promise<Answer | { error: string }> {
  const t = await c.token();
  if (typeof t !== "string") return t;
  const r = await f(t);
  if (r.status !== 401) return r;
  const fresh = await c.token(true);
  return typeof fresh === "string" ? f(fresh) : fresh;
}

/** Bytes [from, to) of the file, whole or an error */
export async function part(f: FileParts, from: number, to: number): Promise<Uint8Array<ArrayBuffer>> {
  const b = await f.read(from, to - from);
  if (b.byteLength !== to - from) throw new Error("the video changed while it was sent");
  return b;
}
