// Calls and meetings in apps: env.MEET, a proxy to Cloudflare RealtimeKit
// (https://developers.cloudflare.com/realtime/realtimekit/). Plan:
// research/meetings.md.
//
// A worker app with "meet": true (or {"webhook": "/path", "events": [...]})
// in openpolsia.json gets env.MEET: an RPC stub of AppMeet (ctx.exports,
// sandboxBindings in app-serve.ts) with props { companyId, app, env, tier }
// the app can't change. The platform's API token (CF_REALTIME_TOKEN) sees
// every meeting of the one RealtimeKit app all companies share
// (CF_REALTIME_APP_ID), so it never reaches an app: every meeting made here
// is written to D1 (meet_meeting) with its company and environment, and
// every call checks that what it touches is the caller's:
//
//   const m = await env.MEET.createMeeting({ title: "Intro call", notes: true });
//   const p = await env.MEET.addParticipant(m.id, { name: "Ann", preset_name: "group_call_guest" });
//   // p.token goes to the browser: RealtimeKit's web SDK or UI kit joins with it
//
// Meetings are shared by the company's apps within one environment (the
// booking app makes a room, the meet app runs it); preview and production
// never see each other's. Recordings and sessions are checked through the
// meeting they belong to. Presets belong to the whole RealtimeKit app: the
// standard ones (SHARED_PRESETS) are read-only, a company's own are stored
// under its prefix (presetPrefix) and only it reaches them. Not passed
// through at all: livestreams, RTMP, SIP, custom storage, recording an
// arbitrary URL, webhooks and app settings (costs we can't meter, media
// sent where we can't see it).
//
// Caps (MEET_LIMITS): people in a call at once, participant minutes per
// company per UTC day (D1 daily_cap meet_min:<company>), tokens of at most
// a day. Metering and the rest of the lifecycle come from RealtimeKit's
// signed webhooks (meet-events.ts), so a recording started from the browser
// is counted too.
//
// Setup: the Worker secret CF_REALTIME_TOKEN (an API token with "Realtime
// Admin" on the account CF_REALTIME_ACCOUNT_ID, else CF_ACCOUNT_ID) and
// the setting CF_REALTIME_APP_ID (wrangler.json).

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv, Tier } from "../hosting/app-serve";
import { capDay, reserveDailyLimit } from "../../platform/caps";
import { meetPriceText, MEET_MARKUP_BPS } from "../../platform/usage";
import { ScopedFiles, FilesError } from "../files/files";
import { regionEnv } from "../../platform/region-files";
import { outsideEuRefusalStrict } from "../../platform/outside-eu";

declare module "../../platform/types" {
  interface Env {
    /** Cloudflare API token with "Realtime Admin" (meet.ts); the account is CF_ACCOUNT_ID */
    CF_REALTIME_TOKEN?: string;
    /** The RealtimeKit app all companies' meetings are in (not a secret) */
    CF_REALTIME_APP_ID?: string;
    /** Its Cloudflare account (default CF_ACCOUNT_ID) */
    CF_REALTIME_ACCOUNT_ID?: string;
    /** Burst limit of env.MEET calls per company (wrangler.json ratelimits) */
    MEET_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  }
}

export const MEET_LIMITS = {
  /** People in one call at once (live), by environment */
  participants: { production: 10, preview: 3 } as Record<AppEnv, number>,
  /** Participant minutes per company per UTC day (all its calls together) */
  dailyMinutes: 1000,
  /** A participant token works this long (a new one: refreshToken) */
  tokenHours: 24,
  /** One recording at most this long (RealtimeKit allows 24 hours) */
  recordingMaxSeconds: 4 * 3600,
  /** Meetings made per company per UTC day */
  meetingsPerDay: 200,
  /** Participants added to one meeting (records, not people at once) */
  participantsPerMeeting: 500,
  /** Presets of one company */
  ownPresets: 20,
  /** Audio and video files are deleted this long after they were stored */
  fileRetentionDays: 30,
  /** env.MEET calls per company per minute (the MEET_RATE binding's own
   *  setting in wrangler.json says the same) */
  callsPerMinute: 60
} as const;

/** RealtimeKit's standard presets every company may use (read-only). */
export const SHARED_PRESETS = ["group_call_host", "group_call_participant", "group_call_guest", "webinar_presenter", "webinar_viewer"] as const;

/** The prices (RealtimeKit's list prices + MEET_MARKUP_BPS) are in usage.ts (meet_minutes and friends). */

export class MeetError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

// ---------- RealtimeKit's REST API ----------

export interface RtkAnswer {
  status: number;
  json: any;
}
/** One call to RealtimeKit's REST API, path relative to the app
 *  (/meetings, /recordings/...). */
export type RtkCall = (method: string, path: string, body?: unknown, query?: Record<string, string>) => Promise<RtkAnswer>;

export const RTK_API = "https://api.cloudflare.com/client/v4/accounts";

/** The REST client with the platform's token, or null when it isn't set up. */
export function rtkClient(env: Pick<Env, "CF_ACCOUNT_ID" | "CF_REALTIME_ACCOUNT_ID" | "CF_REALTIME_TOKEN" | "CF_REALTIME_APP_ID">): RtkCall | null {
  const account = env.CF_REALTIME_ACCOUNT_ID || env.CF_ACCOUNT_ID;
  const token = env.CF_REALTIME_TOKEN;
  const appId = env.CF_REALTIME_APP_ID;
  if (!account || !token || !appId) return null;
  return async (method, path, body, query) => {
    const u = new URL(`${RTK_API}/${encodeURIComponent(account)}/realtime/kit/${encodeURIComponent(appId)}${path}`);
    for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
    const res = await fetch(u.toString(), {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000)
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
}

/** RealtimeKit's error in a line (its own words: about the request, never
 *  the token), or the status. */
export function rtkErrorText(a: RtkAnswer): string {
  const j = a.json || {};
  const m = j.error?.message || j.errors?.[0]?.message || j.message || (typeof j.error === "string" ? j.error : "");
  return m ? String(m).replace(/\s+/g, " ").slice(0, 300) : `status ${a.status}`;
}

/** data of a successful answer; a MeetError in our words otherwise. */
export function rtkData(a: RtkAnswer, what: string): any {
  if (a.status >= 200 && a.status < 300 && a.json && a.json.success !== false) return a.json.data ?? a.json;
  if (a.status === 429) throw new MeetError(429, "Calls are busy right now. Try again in a minute.");
  if (a.status === 404) throw new MeetError(404, `${what}: not found.`);
  if (a.status >= 500) throw new MeetError(502, `${what}: RealtimeKit couldn't be reached. Try again in a minute.`);
  throw new MeetError(400, `${what}: ${rtkErrorText(a)}`);
}

// ---------- Checking what apps send ----------

/** A spec of allowed keys: a type name, a list of allowed values, or a
 *  nested spec. Anything else in the input is refused with its name. */
type Spec = { [key: string]: "string" | "boolean" | "number" | "strings" | readonly (string | number | boolean)[] | Spec | ((v: unknown, at: string) => unknown) };

function checkSpec(raw: unknown, spec: Spec, at: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new MeetError(400, `${at} must be an object.`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined) continue;
    const s = spec[k];
    const where = at ? `${at}.${k}` : k;
    if (!s) throw new MeetError(400, `${where} isn't allowed. Allowed${at ? ` in ${at}` : ""}: ${Object.keys(spec).join(", ")}.`);
    if (typeof s === "function") out[k] = s(v, where);
    else if (Array.isArray(s)) {
      if (!s.includes(v as never)) throw new MeetError(400, `${where} must be one of ${s.join(", ")}.`);
      out[k] = v;
    } else if (s === "string") {
      if (typeof v !== "string" || v.length > 500) throw new MeetError(400, `${where} must be text (at most 500 characters).`);
      out[k] = v;
    } else if (s === "boolean") {
      if (typeof v !== "boolean") throw new MeetError(400, `${where} must be true or false.`);
      out[k] = v;
    } else if (s === "number") {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new MeetError(400, `${where} must be a number.`);
      out[k] = v;
    } else if (s === "strings") {
      if (!Array.isArray(v) || v.length > 100 || v.some((x) => typeof x !== "string" || x.length > 200)) throw new MeetError(400, `${where} must be a list of texts (at most 100).`);
      out[k] = v;
    } else out[k] = checkSpec(v, s as Spec, where);
  }
  return out;
}

const httpsUrl = (v: unknown, at: string) => {
  if (typeof v !== "string" || v.length > 2000) throw new MeetError(400, `${at} must be an https:// address.`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new MeetError(400, `${at} must be an https:// address.`);
  }
  if (u.protocol !== "https:") throw new MeetError(400, `${at} must be an https:// address.`);
  return u.toString();
};
const between = (lo: number, hi: number) => (v: unknown, at: string) => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw new MeetError(400, `${at} must be a number from ${lo} to ${hi}.`);
  return v;
};

const AUDIO_CONFIG: Spec = { channel: ["mono", "stereo"], codec: ["MP3", "AAC"], export_file: "boolean" };
const VIDEO_CONFIG: Spec = {
  codec: ["H264", "VP8", "VP9"],
  export_file: "boolean",
  height: between(1, 1920),
  width: between(1, 1920),
  watermark: { position: ["left top", "right top", "left bottom", "right bottom"], size: { height: between(1, 1920), width: between(1, 1920) }, url: httpsUrl }
};
const RECORDING_OPTIONS: Spec = {
  audio_config: AUDIO_CONFIG,
  video_config: VIDEO_CONFIG,
  file_name_prefix: (v: unknown, at: string) => {
    if (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new MeetError(400, `${at}: letters, digits, _ and -, at most 64.`);
    return v;
  },
  max_seconds: between(60, MEET_LIMITS.recordingMaxSeconds)
};
const AI_CONFIG: Spec = {
  summarization: {
    summary_type: ["general", "team_meeting", "sales_call", "client_check_in", "interview", "daily_standup", "one_on_one_meeting", "lecture", "code_review"],
    text_format: ["plain_text", "markdown"],
    word_limit: between(150, 1000)
  },
  transcription: { keywords: "strings", language: "string", profanity_filter: "boolean" }
};
/** What a meeting may say about itself (create, PATCH, PUT). Not here:
 *  live_stream_on_start, enable_sip, recording_config.storage_config,
 *  .live_streaming_config, .realtimekit_bucket_config. */
const MEETING_SPEC: Spec = {
  title: "string",
  preferred_region: "string",
  record_on_start: "boolean",
  persist_chat: "boolean",
  summarize_on_end: "boolean",
  transcribe_on_end: "boolean",
  session_keep_alive_time_in_secs: between(60, 600),
  ai_config: AI_CONFIG,
  recording_config: RECORDING_OPTIONS,
  status: ["ACTIVE", "INACTIVE"]
};
/** RealtimeKit's fields that the platform does itself (meet-transcribe.ts):
 *  RealtimeKit's own transcription covers the whole call, also what was said
 *  before recording, so it always gets false for these two. */
const RTK_OFF = { transcribe_on_end: false, summarize_on_end: false };
/** A separate audio file with every recording: what the transcript is made of */
const audioFile = (v: unknown) => ({ codec: "MP3", channel: "mono", ...((v || {}) as Record<string, unknown>), export_file: true });

interface OurFields {
  maxParticipants?: number;
  notes?: boolean;
  followUp?: FollowUp | null;
  transcribe?: boolean;
  summarize?: boolean;
  aiConfig?: Record<string, unknown>;
}
/** Ours, beside RealtimeKit's: kept in D1, never sent */
const OUR_MEETING_KEYS = ["maxParticipants", "notes", "followUp"];

export interface FollowUp {
  email: string;
  name?: string;
}

function followUpOf(v: unknown): FollowUp | null {
  if (v === null) return null;
  const o = checkSpec(v, { email: "string", name: "string" }, "followUp") as { email?: string; name?: string };
  const email = String(o.email || "").trim().toLowerCase();
  if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(email) || email.length > 254) throw new MeetError(400, "followUp.email must be one email address.");
  return { email, ...(o.name ? { name: String(o.name).slice(0, 100) } : {}) };
}

/** A meeting's body for RealtimeKit and our own fields, checked. */
export function meetingInput(raw: unknown, appEnv: AppEnv, forCreate: boolean, replace = false): { body: Record<string, unknown>; ours: OurFields } {
  const o = raw === undefined || raw === null ? {} : raw;
  if (typeof o !== "object" || Array.isArray(o)) throw new MeetError(400, "Give the meeting's options as an object, e.g. { title: \"Intro call\" }.");
  const rest: Record<string, unknown> = {};
  const ours: OurFields = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (!OUR_MEETING_KEYS.includes(k)) {
      rest[k] = v;
      continue;
    }
    if (v === undefined) continue;
    if (k === "maxParticipants") {
      const cap = MEET_LIMITS.participants[appEnv];
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > cap) throw new MeetError(400, `maxParticipants must be a whole number from 1 to ${cap}${appEnv === "preview" ? " in a preview" : ""}.`);
      ours.maxParticipants = v as number;
    } else if (k === "notes") {
      if (typeof v !== "boolean") throw new MeetError(400, "notes must be true or false.");
      ours.notes = v;
    } else ours.followUp = followUpOf(v);
  }
  let body: Record<string, unknown>;
  try {
    body = checkSpec(rest, MEETING_SPEC, "");
  } catch (e) {
    if (e instanceof MeetError) throw new MeetError(400, e.message.replace(/^\./, "") + (/isn't allowed/.test(e.message) ? " (and ours: maxParticipants, notes, followUp)" : ""));
    throw e;
  }
  if (forCreate && body.status) throw new MeetError(400, "status is for updateMeeting.");
  if (typeof body.title === "string") body.title = body.title.slice(0, 200);
  // Every recording of a meeting stops after MEET_LIMITS.recordingMaxSeconds
  if (forCreate || replace || body.recording_config) {
    const rc = (body.recording_config || {}) as Record<string, unknown>;
    body.recording_config = { ...rc, audio_config: audioFile(rc.audio_config), max_seconds: Math.min(Number(rc.max_seconds) || MEET_LIMITS.recordingMaxSeconds, MEET_LIMITS.recordingMaxSeconds) };
  }
  // Transcripts and summaries are the platform's, of recordings only
  if (replace || typeof body.transcribe_on_end === "boolean") ours.transcribe = body.transcribe_on_end === true;
  if (replace || typeof body.summarize_on_end === "boolean") ours.summarize = body.summarize_on_end === true;
  if (replace || body.ai_config) ours.aiConfig = (body.ai_config as Record<string, unknown>) || {};
  delete body.ai_config;
  if (forCreate || replace || ours.transcribe !== undefined || ours.summarize !== undefined) Object.assign(body, RTK_OFF);
  return { body, ours };
}

/** Permissions a company's own preset can't have: a hidden participant
 *  (someone listening unseen), a recorder or livestreamer of its own. */
export function presetBlockReason(p: unknown): string | null {
  if (!p || typeof p !== "object") return null;
  const perms = (p as any).permissions;
  if (perms && typeof perms === "object") {
    if (perms.hidden_participant === true) return "permissions.hidden_participant can't be true (everyone in a call is seen).";
    if (perms.is_recorder === true) return "permissions.is_recorder can't be true.";
    if (perms.recorder_type !== undefined && perms.recorder_type !== "NONE") return 'permissions.recorder_type must be "NONE".';
    if (perms.can_livestream === true) return "permissions.can_livestream can't be true (livestreams aren't available).";
    if (perms.can_accept_production_requests === true) return "permissions.can_accept_production_requests can't be true (livestreams aren't available).";
    // Breakout rooms (connected meetings) are meetings RealtimeKit makes
    // itself: not ours, so not metered or capped
    const cm = perms.connected_meetings;
    if (cm !== undefined && (typeof cm !== "object" || cm === null || Object.values(cm).some((v) => v !== false))) return "permissions.connected_meetings must all be false (breakout rooms aren't available).";
  }
  const cfg = (p as any).config;
  if (cfg && typeof cfg === "object" && typeof cfg.view_type === "string" && !["GROUP_CALL", "WEBINAR", "AUDIO_ROOM"].includes(cfg.view_type)) return "config.view_type must be GROUP_CALL, WEBINAR or AUDIO_ROOM.";
  return null;
}

/** A preset name as the app writes it: letters, digits, _ and -. */
const PRESET_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** The prefix of a company's own presets at RealtimeKit (all companies
 *  share the app), per environment (a preview never changes the live
 *  app's): c<12 hex of SHA-256(company id, environment)>_ */
export async function presetPrefix(companyId: string, appEnv: AppEnv = "production"): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("meet-preset|" + companyId + (appEnv === "preview" ? "|preview" : ""))));
  return "c" + [...h.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("") + "_";
}

// ---------- openpolsia.json "meet" ----------

export interface MeetAppSettings {
  /** The app's path RealtimeKit's events are sent to, or null: none */
  webhook: string | null;
  /** Which events; empty: all */
  events: string[];
}
const MEET_EVENT_NAMES = ["meeting.started", "meeting.ended", "meeting.participantJoined", "meeting.participantLeft", "meeting.chatSynced", "recording.statusUpdate", "meeting.transcript", "meeting.summary"];
export const MEET_ENV_NAMES = ["MEET", "MEET_WEBHOOK_SECRET"];

/** "meet": true, or {"webhook": "/path", "events": [...]} (default: all events). */
export function parseMeetSettings(v: unknown, file: string): MeetAppSettings | { error: string } {
  const example = `"meet": {"webhook": "/meet/events", "events": ["meeting.ended", "recording.statusUpdate"]}`;
  if (v === true) return { webhook: null, events: [] };
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: `"meet" in ${file} must be true, or like ${example}.` };
  const extra = Object.keys(v).filter((k) => k !== "webhook" && k !== "events");
  if (extra.length) return { error: `"meet" in ${file} has unknown keys (${extra.slice(0, 5).join(", ")}); only "webhook" and "events", like ${example}.` };
  const o = v as { webhook?: unknown; events?: unknown };
  if (o.webhook === undefined) {
    if (o.events !== undefined) return { error: `"meet" in ${file} lists events but no "webhook" path to send them to, like ${example}.` };
    return { webhook: null, events: [] };
  }
  if (typeof o.webhook !== "string" || !/^\/[A-Za-z0-9._~\/-]{0,199}$/.test(o.webhook) || o.webhook.includes("//") || /(^|\/)\.\.?(\/|$)/.test(o.webhook)) {
    return { error: `"webhook" of "meet" in ${file} must be a path of the app, like "/meet/events" (no query).` };
  }
  if (o.events === undefined) return { webhook: o.webhook, events: [] };
  if (!Array.isArray(o.events) || o.events.some((e) => typeof e !== "string" || !MEET_EVENT_NAMES.includes(e))) {
    return { error: `"events" of "meet" in ${file} lists RealtimeKit's events: ${MEET_EVENT_NAMES.join(", ")}.` };
  }
  return { webhook: o.webhook, events: [...new Set(o.events as string[])] };
}

/** The same, read leniently from a deployed version: null when absent or no longer valid. */
export function lenientMeetSettings(v: unknown): MeetAppSettings | null {
  if (v === undefined || v === false) return null;
  const s = parseMeetSettings(v, "openpolsia.json");
  return "error" in s ? null : s;
}

/** deployApp's note for an app with "meet" (perRecordedMinute: the notice's date has come). */
export function meetDeployNote(s: MeetAppSettings, perRecordedMinute = false) {
  return {
    env: s.webhook ? MEET_ENV_NAMES : ["MEET"],
    how:
      'const m = await env.MEET.createMeeting({ title, notes: true }); const p = await env.MEET.addParticipant(m.id, { name, preset_name: "group_call_guest" }); the browser joins with p.token (RealtimeKit\'s web UI kit or SDK). Presets: group_call_host, group_call_participant, group_call_guest (waiting room), webinar_presenter, webinar_viewer, or your own (createPreset). With transcribe_on_end (and summarize_on_end) each recording (startRecording) gets a transcript (and the call a summary) within half an hour: only what was recorded, never what was said before. Recordings, transcripts and summaries land in the company\'s files under meetings/<meeting id>/ (env.MEET.files(id)); notes: true writes a meetings/<date>-<title>.md document. Recipe: skill add-meetings.',
    limits: `${MEET_LIMITS.participants.production} people per call (${MEET_LIMITS.participants.preview} in a preview), ${MEET_LIMITS.dailyMinutes.toLocaleString("en-US")} participant minutes a day per company, tokens last ${MEET_LIMITS.tokenHours} hours, recordings at most ${MEET_LIMITS.recordingMaxSeconds / 3600} hours.`,
    cost: `Billed to the monthly budget (RealtimeKit's price + ${MEET_MARKUP_BPS / 100}%): ${meetPriceText("meet_minutes")} per minute per person, ${meetPriceText("meet_recording_minutes")} per recorded minute, its transcript ${perRecordedMinute ? `${meetPriceText("meet_transcribed_minutes")} per recorded minute (${meetPriceText("meet_transcribed_other_minutes")} in a language other than English, Spanish, French, German, Hindi, Russian, Portuguese, Japanese, Italian or Dutch, recorded as MP3, the default)` : `${meetPriceText("meet_transcript_minutes")} per recorded minute per person`}, live captions ${meetPriceText("meet_caption_minutes")} per minute per person.`,
    ...(s.webhook ? { webhook: `RealtimeKit's events for this app's meetings go to ${s.webhook} (POST, JSON), with header ${MEET_SIGNATURE_HEADER}: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with env.MEET_WEBHOOK_SECRET>. Header x-openpolsia-event-id is the same on every try: skip a repeat. Check it, and answer 2xx.` } : {})
  };
}

// ---------- The webhook secret of an app environment ----------

/** env.MEET_WEBHOOK_SECRET of an app environment: derived, never stored. */
export async function meetWebhookSecret(authSecret: string, companyId: string, app: string, appEnv: AppEnv): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(authSecret || "meet"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`meet-webhook|${companyId}|${app}|${appEnv}`)));
  return "mwhsec_" + [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** x-openpolsia-signature for a body: t=<unix seconds>,v1=<hex HMAC-SHA256
 *  of "<t>.<body>"> with the app environment's secret. */
export async function meetSignature(secret: string, body: string, nowMs = Date.now()): Promise<string> {
  const t = Math.floor(nowMs / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
  return `t=${t},v1=${[...sig].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const MEET_SIGNATURE_HEADER = "x-openpolsia-signature";

// ---------- Rows ----------

export interface MeetingRow {
  id: string;
  company_id: string;
  app: string;
  env: AppEnv;
  tier: string;
  title: string;
  max_participants: number;
  notes: number;
  follow_up: string | null;
  /** Its recordings are written out, and summarized (meet-transcribe.ts) */
  transcribe: number;
  summarize: number;
  /** The app's ai_config, as JSON */
  ai_config: string | null;
  created_at: string;
}

/** Minutes the company's calls used today (counted at each leave) plus the
 *  calls in progress (since each live person joined). */
export async function minutesToday(db: D1Database, companyId: string, now = Date.now()): Promise<{ counted: number; live: number; people: number }> {
  const row = await db.prepare("SELECT n FROM daily_cap WHERE day = ? AND kind = ?").bind(capDay(now), `meet_min:${companyId}`).first<{ n: number }>().catch(() => null);
  const live = await db
    .prepare("SELECT COUNT(*) AS people, COALESCE(SUM(MAX(0, ? - joined_at)), 0) AS ms FROM meet_presence WHERE company_id = ? AND left_at IS NULL")
    .bind(now, companyId)
    .first<{ people: number; ms: number }>()
    .catch(() => null);
  return { counted: Number(row?.n) || 0, live: Math.ceil((Number(live?.ms) || 0) / 60_000), people: Number(live?.people) || 0 };
}

/** People in one meeting now (joined, not left). */
export async function liveInMeeting(db: D1Database, meetingId: string): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM meet_presence WHERE meeting_id = ? AND left_at IS NULL").bind(meetingId).first<{ n: number }>();
  return Number(r?.n) || 0;
}

/** A list RealtimeKit answered (an array, or { <key>: [...] }) with only
 *  the items that pass: a filter in the query is RealtimeKit's promise,
 *  this is ours. */
function onlyOf(data: any, keep: (x: any) => boolean, key: string): any {
  if (Array.isArray(data)) return data.filter(keep);
  if (data && typeof data === "object" && Array.isArray(data[key])) return { ...data, [key]: data[key].filter(keep) };
  return { [key]: [] };
}

/** The folder of a session's files in its meeting's. */
export const sessionFolder = (sessionId: string) => sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);

/** A session's summary, made by the cron (again, when it has one). */
export async function queueSummary(db: D1Database, meeting: { id: string; company_id: string }, sessionId: string, nowIso: string): Promise<void> {
  const name = `${sessionFolder(sessionId)}/summary.md`;
  await db
    .prepare(
      `INSERT INTO meet_file (key, meeting_id, company_id, session_id, name, kind, source_url, status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, 'summary', NULL, 'pending', 0, ?)
       ON CONFLICT(key) DO UPDATE SET status = 'pending', source_url = NULL, attempts = 0, next_at = NULL, note = NULL`
    )
    .bind(`${meeting.id}/${name}`, meeting.id, meeting.company_id, sessionId, name, nowIso)
    .run();
}

// ---------- The proxy ----------

export interface MeetCaller {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

export interface MeetDeps {
  rtk: RtkCall | null;
  db: D1Database;
  files?: R2Bucket;
  now?: () => number;
}

const MEETING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANY_ID = /^[A-Za-z0-9_-]{1,100}$/;

function idOf(v: unknown, what: string, re = MEETING_ID): string {
  if (typeof v !== "string" || !re.test(v)) throw new MeetError(400, `Give the ${what} (as RealtimeKit gave it).`);
  return v;
}

/** One app environment's view of RealtimeKit: only its company's meetings
 *  in its environment. Every method throws MeetError with our words. */
export class MeetProxy {
  constructor(
    private d: MeetDeps,
    private c: MeetCaller
  ) {}

  private get now() {
    return (this.d.now || Date.now)();
  }

  private rtk(): RtkCall {
    if (this.c.tier !== "paid") throw new MeetError(402, "Calls need a saved card with a monthly top-up or auto-recharge.");
    if (!this.d.rtk) throw new MeetError(503, "Calls aren't available right now.");
    return this.d.rtk;
  }

  /** The meeting, when it is this company's in this environment. */
  async own(meetingId: unknown): Promise<MeetingRow> {
    const id = idOf(meetingId, "meeting id");
    const row = await this.d.db
      .prepare("SELECT * FROM meet_meeting WHERE id = ? AND company_id = ? AND env = ?")
      .bind(id.toLowerCase(), this.c.companyId, this.c.env)
      .first<MeetingRow>();
    if (!row) throw new MeetError(404, `There is no meeting ${id} in this company${this.c.env === "preview" ? "'s preview" : ""}.`);
    return row;
  }

  private shape(row: MeetingRow, data: any) {
    let followUp: FollowUp | null = null;
    try {
      followUp = row.follow_up ? JSON.parse(row.follow_up) : null;
    } catch {}
    return { ...(data && typeof data === "object" ? data : {}), id: row.id, maxParticipants: row.max_participants, notes: !!row.notes, transcribe_on_end: !!row.transcribe, summarize_on_end: !!row.summarize, followUp, app: row.app, env: row.env };
  }

  // ----- Meetings -----

  async createMeeting(options: unknown) {
    const rtk = this.rtk();
    const { body, ours } = meetingInput(options, this.c.env, true);
    if (!(await reserveDailyLimit(this.d.db, `meet_new:${this.c.companyId}`, MEET_LIMITS.meetingsPerDay))) {
      throw new MeetError(429, `The company made ${MEET_LIMITS.meetingsPerDay} meetings today, the daily limit. Reuse a meeting (a room works again and again), or try tomorrow.`);
    }
    const data = rtkData(await rtk("POST", "/meetings", body), "Creating the meeting");
    const id = String(data?.id || "").toLowerCase();
    if (!MEETING_ID.test(id)) throw new MeetError(502, "Creating the meeting: RealtimeKit's answer had no id.");
    const max = ours.maxParticipants ?? MEET_LIMITS.participants[this.c.env];
    await this.d.db
      .prepare(
        `INSERT INTO meet_meeting (id, company_id, app, env, tier, title, max_participants, notes, follow_up, transcribe, summarize, ai_config, rtk_off, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .bind(id, this.c.companyId, this.c.app, this.c.env, this.c.tier, String(body.title || "").slice(0, 200), max, ours.notes ? 1 : 0, ours.followUp ? JSON.stringify(ours.followUp) : null, ours.transcribe ? 1 : 0, ours.summarize ? 1 : 0, ours.aiConfig ? JSON.stringify(ours.aiConfig) : null, new Date(this.now).toISOString())
      .run();
    return this.shape({ id, app: this.c.app, env: this.c.env, max_participants: max, notes: ours.notes ? 1 : 0, follow_up: ours.followUp ? JSON.stringify(ours.followUp) : null, transcribe: ours.transcribe ? 1 : 0, summarize: ours.summarize ? 1 : 0 } as MeetingRow, data);
  }

  async getMeeting(meetingId: unknown) {
    const row = await this.own(meetingId);
    const data = rtkData(await this.rtk()("GET", `/meetings/${row.id}`), "The meeting");
    return this.shape(row, data);
  }

  async listMeetings(options: unknown = {}) {
    const o = checkSpec(options, { limit: between(1, 100), before: "string" }, "options") as { limit?: number; before?: string };
    const { results } = await this.d.db
      .prepare(
        `SELECT id, app, title, max_participants, notes, created_at FROM meet_meeting WHERE company_id = ? AND env = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?`
      )
      .bind(this.c.companyId, this.c.env, o.before || "9999", Math.floor(o.limit || 50))
      .all<any>();
    return { meetings: (results || []).map((r) => ({ id: r.id, app: r.app, title: r.title, maxParticipants: r.max_participants, notes: !!r.notes, createdAt: r.created_at })) };
  }

  /** PATCH by default; replace: true sends PUT (RealtimeKit's replace). */
  async updateMeeting(meetingId: unknown, options: unknown, replace = false) {
    const row = await this.own(meetingId);
    const { body, ours } = meetingInput(options, this.c.env, false, replace);
    let data: any = null;
    if (Object.keys(body).length || replace) data = rtkData(await this.rtk()(replace ? "PUT" : "PATCH", `/meetings/${row.id}`, body), "Updating the meeting");
    const sets: string[] = [];
    const args: unknown[] = [];
    if (ours.maxParticipants !== undefined) (sets.push("max_participants = ?"), args.push(ours.maxParticipants));
    if (ours.notes !== undefined) (sets.push("notes = ?"), args.push(ours.notes ? 1 : 0));
    if (ours.followUp !== undefined) (sets.push("follow_up = ?"), args.push(ours.followUp ? JSON.stringify(ours.followUp) : null));
    if (typeof body.title === "string") (sets.push("title = ?"), args.push(body.title));
    if (ours.transcribe !== undefined) (sets.push("transcribe = ?"), args.push(ours.transcribe ? 1 : 0));
    if (ours.summarize !== undefined) (sets.push("summarize = ?"), args.push(ours.summarize ? 1 : 0));
    if (ours.aiConfig) (sets.push("ai_config = ?"), args.push(JSON.stringify(ours.aiConfig)));
    if (body.transcribe_on_end === false) sets.push("rtk_off = 1");
    if (sets.length) await this.d.db.prepare(`UPDATE meet_meeting SET ${sets.join(", ")} WHERE id = ?`).bind(...args, row.id).run();
    // Switched on while it records: that recording is written out too, not
    // one that stopped before. Switched off: what was recorded until then
    // still is, and nothing after it, also when the recording goes on
    const running = "meeting_id = ? AND metered = 0 AND stopped_at IS NULL AND status NOT IN ('UPLOADING', 'UPLOADED', 'ERRORED')";
    if (ours.transcribe || ours.summarize)
      await this.d.db
        .prepare(`UPDATE meet_recording SET transcribe = MAX(transcribe, ?1), summarize = MAX(summarize, ?2), off_at = CASE WHEN ?1 THEN NULL ELSE off_at END WHERE ${running.replace("?", "?3")}`)
        .bind(ours.transcribe ? 1 : 0, ours.summarize ? 1 : 0, row.id)
        .run();
    if (ours.transcribe === false) await this.d.db.prepare(`UPDATE meet_recording SET off_at = ? WHERE transcribe = 1 AND off_at IS NULL AND ${running}`).bind(this.now, row.id).run();
    const fresh = (await this.d.db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(row.id).first<MeetingRow>()) || row;
    return this.shape(fresh, data ?? rtkData(await this.rtk()("GET", `/meetings/${row.id}`), "The meeting"));
  }

  // ----- Participants -----

  private async presetName(raw: unknown): Promise<{ name: string; captions: boolean }> {
    if (typeof raw !== "string" || !raw) throw new MeetError(400, `Give preset_name: ${SHARED_PRESETS.join(", ")}, or one of the company's own (presets()).`);
    if ((SHARED_PRESETS as readonly string[]).includes(raw)) return { name: raw, captions: false };
    if (!PRESET_NAME.test(raw)) throw new MeetError(400, `There is no preset "${raw.slice(0, 40)}". Presets: ${SHARED_PRESETS.join(", ")}, and the company's own (presets()).`);
    const own = await this.d.db.prepare("SELECT preset_id, captions FROM meet_preset WHERE company_id = ? AND env = ? AND name = ?").bind(this.c.companyId, this.c.env, raw).first<{ preset_id: string; captions: number }>();
    if (!own) throw new MeetError(404, `There is no preset "${raw}". Presets: ${SHARED_PRESETS.join(", ")}, and the company's own (presets()).`);
    return { name: (await presetPrefix(this.c.companyId, this.c.env)) + raw, captions: !!own.captions };
  }

  /** Room for one more person, and minutes left today; else a MeetError. */
  private async roomFor(row: MeetingRow) {
    const live = await liveInMeeting(this.d.db, row.id);
    if (live >= row.max_participants) throw new MeetError(409, `This call is full: ${row.max_participants} ${row.max_participants === 1 ? "person" : "people"} at most.`);
    const m = await minutesToday(this.d.db, this.c.companyId, this.now);
    if (m.counted + m.live >= MEET_LIMITS.dailyMinutes) {
      throw new MeetError(429, `The company's calls used today's ${MEET_LIMITS.dailyMinutes.toLocaleString("en-US")} participant minutes (the daily limit). It resets at 00:00 UTC.`);
    }
  }

  private tokenWindow() {
    return { expires_on: new Date(this.now + MEET_LIMITS.tokenHours * 3600_000).toISOString() };
  }

  async addParticipant(meetingId: unknown, options: unknown) {
    const row = await this.own(meetingId);
    const rtk = this.rtk();
    const o = checkSpec(options, { name: "string", picture: httpsUrl, preset_name: "string", custom_participant_id: "string" }, "options") as Record<string, string>;
    const preset = await this.presetName(o.preset_name);
    const custom = o.custom_participant_id ?? crypto.randomUUID();
    if (!ANY_ID.test(custom)) throw new MeetError(400, "custom_participant_id: letters, digits, _ and -, at most 100 (your own id for the person, never their email).");
    await this.roomFor(row);
    const count = await this.d.db.prepare("SELECT COUNT(*) AS n FROM meet_participant WHERE meeting_id = ?").bind(row.id).first<{ n: number }>();
    if ((Number(count?.n) || 0) >= MEET_LIMITS.participantsPerMeeting) throw new MeetError(429, `This meeting has ${MEET_LIMITS.participantsPerMeeting} participants, the most one meeting can have: make a new meeting.`);
    const body = { ...(o.name ? { name: o.name.slice(0, 100) } : {}), ...(o.picture ? { picture: o.picture } : {}), preset_name: preset.name, custom_participant_id: custom, token: this.tokenWindow() };
    const data = rtkData(await rtk("POST", `/meetings/${row.id}/participants`, body), "Adding the participant");
    const pid = String(data?.id || "");
    if (!ANY_ID.test(pid)) throw new MeetError(502, "Adding the participant: RealtimeKit's answer had no id.");
    await this.d.db
      .prepare("INSERT OR REPLACE INTO meet_participant (meeting_id, custom_id, participant_id, company_id, captions, preset, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(row.id, custom, pid, this.c.companyId, preset.captions ? 1 : 0, String(o.preset_name), new Date(this.now).toISOString())
      .run();
    return this.presetOut(data);
  }

  /** A participant of this meeting (added through env.MEET). */
  private async ownParticipant(row: MeetingRow, participantId: unknown): Promise<string> {
    const pid = idOf(participantId, "participant id", ANY_ID);
    const p = await this.d.db.prepare("SELECT participant_id FROM meet_participant WHERE meeting_id = ? AND participant_id = ?").bind(row.id, pid).first();
    if (!p) throw new MeetError(404, `There is no participant ${pid} in this meeting.`);
    return pid;
  }

  /** Our own presets go back to the app by the name it gave them. */
  private presetOut(data: any) {
    if (data && typeof data === "object" && typeof data.preset_name === "string") {
      const m = /^c[0-9a-f]{12}_(.+)$/.exec(data.preset_name);
      if (m) return { ...data, preset_name: m[1] };
    }
    return data;
  }

  async listParticipants(meetingId: unknown) {
    const row = await this.own(meetingId);
    const data = rtkData(await this.rtk()("GET", `/meetings/${row.id}/participants`, undefined, { per_page: "100" }), "The participants");
    return Array.isArray(data) ? data.map((p) => this.presetOut(p)) : data;
  }

  async getParticipant(meetingId: unknown, participantId: unknown) {
    const row = await this.own(meetingId);
    const pid = await this.ownParticipant(row, participantId);
    return this.presetOut(rtkData(await this.rtk()("GET", `/meetings/${row.id}/participants/${pid}`), "The participant"));
  }

  async updateParticipant(meetingId: unknown, participantId: unknown, options: unknown) {
    const row = await this.own(meetingId);
    const pid = await this.ownParticipant(row, participantId);
    const o = checkSpec(options, { name: "string", picture: httpsUrl, preset_name: "string" }, "options") as Record<string, string>;
    const body: Record<string, unknown> = { ...(o.name ? { name: o.name.slice(0, 100) } : {}), ...(o.picture ? { picture: o.picture } : {}) };
    if (o.preset_name !== undefined) {
      const preset = await this.presetName(o.preset_name);
      body.preset_name = preset.name;
      await this.d.db.prepare("UPDATE meet_participant SET captions = MAX(captions, ?), preset = ? WHERE meeting_id = ? AND participant_id = ?").bind(preset.captions ? 1 : 0, o.preset_name, row.id, pid).run();
    }
    return this.presetOut(rtkData(await this.rtk()("PATCH", `/meetings/${row.id}/participants/${pid}`, body), "Updating the participant"));
  }

  async deleteParticipant(meetingId: unknown, participantId: unknown) {
    const row = await this.own(meetingId);
    const pid = await this.ownParticipant(row, participantId);
    rtkData(await this.rtk()("DELETE", `/meetings/${row.id}/participants/${pid}`), "Removing the participant");
    return { deleted: pid };
  }

  /** A new token for a participant (the old one keeps working until it
   *  ends: revokeToken). The same checks as a new participant. */
  async refreshToken(meetingId: unknown, participantId: unknown) {
    const row = await this.own(meetingId);
    const pid = await this.ownParticipant(row, participantId);
    await this.roomFor(row);
    const out = rtkData(await this.rtk()("POST", `/meetings/${row.id}/participants/${pid}/token`, this.tokenWindow()), "A new token");
    // created_at is when its newest token was made (a deleted company's
    // meetings with a token of the last day are closed, meet-events.ts)
    await this.d.db.prepare("UPDATE meet_participant SET created_at = ? WHERE meeting_id = ? AND participant_id = ?").bind(new Date(this.now).toISOString(), row.id, pid).run();
    return out;
  }

  async revokeToken(meetingId: unknown, participantId: unknown, token: unknown) {
    const row = await this.own(meetingId);
    const pid = await this.ownParticipant(row, participantId);
    if (typeof token !== "string" || token.length > 4000) throw new MeetError(400, "Give the token to revoke.");
    rtkData(await this.rtk()("DELETE", `/meetings/${row.id}/participants/${pid}/token`, { token }), "Revoking the token");
    return { revoked: true };
  }

  // ----- The call in progress -----

  async activeSession(meetingId: unknown) {
    const row = await this.own(meetingId);
    return rtkData(await this.rtk()("GET", `/meetings/${row.id}/active-session`), "The call in progress");
  }

  private idsBody(options: unknown) {
    const o = checkSpec(options, { participant_ids: "strings", custom_participant_ids: "strings" }, "options") as { participant_ids?: string[]; custom_participant_ids?: string[] };
    if (!o.participant_ids?.length && !o.custom_participant_ids?.length) throw new MeetError(400, "Give participant_ids or custom_participant_ids.");
    return o;
  }

  async kick(meetingId: unknown, options: unknown) {
    const row = await this.own(meetingId);
    return rtkData(await this.rtk()("POST", `/meetings/${row.id}/active-session/kick`, this.idsBody(options)), "Removing people from the call");
  }
  async kickAll(meetingId: unknown) {
    const row = await this.own(meetingId);
    return rtkData(await this.rtk()("POST", `/meetings/${row.id}/active-session/kick-all`, {}), "Ending the call");
  }
  async mute(meetingId: unknown, options: unknown) {
    const row = await this.own(meetingId);
    return rtkData(await this.rtk()("POST", `/meetings/${row.id}/active-session/mute`, this.idsBody(options)), "Muting");
  }
  async muteAll(meetingId: unknown, options: unknown = {}) {
    const row = await this.own(meetingId);
    const o = checkSpec(options, { allow_unmute: "boolean" }, "options");
    return rtkData(await this.rtk()("POST", `/meetings/${row.id}/active-session/mute-all`, o), "Muting everyone");
  }
  async createPoll(meetingId: unknown, options: unknown) {
    const row = await this.own(meetingId);
    const o = checkSpec(options, { question: "string", options: "strings", anonymous: "boolean", hide_votes: "boolean" }, "options");
    if (!o.question || !Array.isArray(o.options) || !(o.options as string[]).length) throw new MeetError(400, "Give question and options.");
    return rtkData(await this.rtk()("POST", `/meetings/${row.id}/active-session/poll`, o), "The poll");
  }

  // ----- Recordings -----

  async startRecording(meetingId: unknown, options: unknown = {}) {
    const row = await this.own(meetingId);
    const o = checkSpec(options, RECORDING_OPTIONS, "options");
    const body = { meeting_id: row.id, ...o, audio_config: audioFile(o.audio_config), max_seconds: Math.min(Number(o.max_seconds) || MEET_LIMITS.recordingMaxSeconds, MEET_LIMITS.recordingMaxSeconds) };
    const data = rtkData(await this.rtk()("POST", "/recordings", body), "Starting the recording");
    await this.noteRecording(data?.id, row);
    return data;
  }

  /** Separate audio per person (webm per participant): not written out, only
   *  startRecording's is. */
  async startTrackRecording(meetingId: unknown, options: unknown = {}) {
    const row = await this.own(meetingId);
    const o = checkSpec(options, { user_ids: "strings", layers: (v: unknown, at: string) => {
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length > 5) throw new MeetError(400, `${at} is { <layer name>: { file_name_prefix, media_kind: "audio" } }.`);
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(k)) throw new MeetError(400, `${at}: layer names are letters, digits, _ and -.`);
        out[k] = checkSpec(x, { file_name_prefix: RECORDING_OPTIONS.file_name_prefix, media_kind: ["audio"] }, `${at}.${k}`);
      }
      return out;
    } }, "options");
    const data = rtkData(await this.rtk()("POST", "/recordings/track", { meeting_id: row.id, ...o }), "Starting the track recording");
    await this.noteRecording(data?.recording?.id ?? data?.id, row, false);
    return data;
  }

  private async noteRecording(id: unknown, row: MeetingRow, spoken = true) {
    if (typeof id !== "string" || !ANY_ID.test(id)) return;
    await this.d.db
      .prepare("INSERT OR IGNORE INTO meet_recording (recording_id, meeting_id, company_id, metered, transcribe, summarize, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)")
      .bind(id, row.id, this.c.companyId, spoken && row.transcribe ? 1 : 0, spoken && row.summarize ? 1 : 0, new Date(this.now).toISOString())
      .run();
  }

  async recordings(meetingId: unknown) {
    const row = await this.own(meetingId);
    const data = rtkData(await this.rtk()("GET", "/recordings", undefined, { meeting_id: row.id, per_page: "100" }), "The recordings");
    // Only this meeting's, whatever the filter did
    return onlyOf(data, (r) => String(r?.meeting_id || r?.meetingId || "").toLowerCase() === row.id, "recordings");
  }

  async activeRecording(meetingId: unknown) {
    const row = await this.own(meetingId);
    return rtkData(await this.rtk()("GET", `/recordings/active-recording/${row.id}`), "The recording in progress");
  }

  /** A recording of one of this company's meetings: from D1 when it went
   *  through here or a webhook, else RealtimeKit's own record says which
   *  meeting it is of. */
  private async ownRecording(recordingId: unknown): Promise<{ id: string; data?: any }> {
    const id = idOf(recordingId, "recording id", ANY_ID);
    const known = await this.d.db.prepare("SELECT meeting_id FROM meet_recording WHERE recording_id = ? AND company_id = ?").bind(id, this.c.companyId).first<{ meeting_id: string }>();
    if (known) {
      await this.own(known.meeting_id);
      return { id };
    }
    const data = rtkData(await this.rtk()("GET", `/recordings/${id}`), "The recording");
    const meetingId = String(data?.meeting_id || data?.meetingId || data?.meeting?.id || "");
    try {
      await this.own(meetingId);
    } catch {
      throw new MeetError(404, `There is no recording ${id} in this company.`);
    }
    return { id, data };
  }

  async recording(recordingId: unknown) {
    const r = await this.ownRecording(recordingId);
    return r.data ?? rtkData(await this.rtk()("GET", `/recordings/${r.id}`), "The recording");
  }

  async stopRecording(recordingId: unknown) {
    return this.recordingAction(recordingId, "stop");
  }
  async pauseRecording(recordingId: unknown) {
    return this.recordingAction(recordingId, "pause");
  }
  async resumeRecording(recordingId: unknown) {
    return this.recordingAction(recordingId, "resume");
  }
  private async recordingAction(recordingId: unknown, action: "stop" | "pause" | "resume") {
    const r = await this.ownRecording(recordingId);
    return rtkData(await this.rtk()("PUT", `/recordings/${r.id}`, { action }), `Recording ${action}`);
  }

  // ----- Sessions (one per time people met in a meeting) -----

  async sessions(meetingId: unknown) {
    const row = await this.own(meetingId);
    const data = rtkData(await this.rtk()("GET", "/sessions", undefined, { associated_id: row.id, per_page: "50" }), "The sessions");
    return onlyOf(data, (x) => String(x?.associated_id || x?.meeting_id || "").toLowerCase() === row.id, "sessions");
  }

  /** A session of one of this company's meetings. */
  private async ownSession(sessionId: unknown): Promise<string> {
    const id = idOf(sessionId, "session id", ANY_ID);
    const known = await this.d.db.prepare("SELECT meeting_id FROM meet_session WHERE session_id = ? AND company_id = ?").bind(id, this.c.companyId).first<{ meeting_id: string }>();
    let meetingId = known?.meeting_id || "";
    if (!meetingId) {
      const data = rtkData(await this.rtk()("GET", `/sessions/${id}`), "The session");
      const s = data?.session ?? data;
      meetingId = String(s?.associated_id || s?.meeting_id || s?.meetingId || "");
    }
    try {
      await this.own(meetingId);
    } catch {
      throw new MeetError(404, `There is no session ${id} in this company.`);
    }
    return id;
  }

  async session(sessionId: unknown) {
    const id = await this.ownSession(sessionId);
    return rtkData(await this.rtk()("GET", `/sessions/${id}`), "The session");
  }
  async sessionParticipants(sessionId: unknown) {
    const id = await this.ownSession(sessionId);
    return rtkData(await this.rtk()("GET", `/sessions/${id}/participants`, undefined, { per_page: "100" }), "The session's participants");
  }
  async sessionChat(sessionId: unknown) {
    const id = await this.ownSession(sessionId);
    return rtkData(await this.rtk()("GET", `/sessions/${id}/chat`), "The session's chat");
  }
  /** The session's transcripts, one per recording: { transcripts: [{ name,
   *  csv }] } ("start ms","peer","user","custom","name","text"). Ours
   *  (meet-transcribe.ts): only what was recorded. */
  async transcript(sessionId: unknown) {
    const id = await this.ownSession(sessionId);
    const transcripts = (await this.texts(id, "transcript")).map((t) => ({ name: t.name, csv: t.text }));
    if (!transcripts.length) throw new MeetError(404, "There is no transcript of this session (yet): only a recording is written out, within half an hour of its end.");
    return { sessionId: id, transcripts };
  }
  /** The session's summary: { summary, name }. */
  async summary(sessionId: unknown) {
    const id = await this.ownSession(sessionId);
    const [t] = await this.texts(id, "summary");
    if (!t) throw new MeetError(404, "There is no summary of this session (yet).");
    return { sessionId: id, summary: t.text, name: t.name };
  }
  /** Asks for a summary of a session with a transcript (for a meeting
   *  without summarize_on_end); once per session: it is an AI run. */
  async generateSummary(sessionId: unknown) {
    const id = await this.ownSession(sessionId);
    const t = await this.d.db.prepare("SELECT meeting_id FROM meet_file WHERE session_id = ? AND company_id = ? AND kind = 'transcript' AND status = 'stored' LIMIT 1").bind(id, this.c.companyId).first<{ meeting_id: string }>();
    if (!t) throw new MeetError(409, "There is no transcript of this session to summarize (yet): only a recording is written out.");
    await this.d.db.prepare("INSERT OR IGNORE INTO meet_session (session_id, meeting_id, company_id) VALUES (?, ?, ?)").bind(id, t.meeting_id, this.c.companyId).run();
    const first = await this.d.db.prepare("UPDATE meet_session SET summary_asked = 1 WHERE session_id = ? AND summary_asked = 0 RETURNING session_id").bind(id).first();
    if (!first) throw new MeetError(409, "A summary of this session was asked for already: summary() gives it.");
    await queueSummary(this.d.db, { id: t.meeting_id, company_id: this.c.companyId }, id, new Date(this.now).toISOString());
    return { sessionId: id, queued: true };
  }

  /** The stored text files of a session, oldest first. */
  private async texts(sessionId: string, kind: "transcript" | "summary"): Promise<{ name: string; text: string }[]> {
    const { results } = await this.d.db
      .prepare("SELECT meeting_id, name FROM meet_file WHERE session_id = ? AND company_id = ? AND kind = ? AND status = 'stored' ORDER BY created_at")
      .bind(sessionId, this.c.companyId, kind)
      .all<{ meeting_id: string; name: string }>();
    const out: { name: string; text: string }[] = [];
    for (const r of results || []) {
      const f = await this.file(r.meeting_id, r.name);
      if (f) out.push({ name: r.name, text: await new Response(f.body).text() });
    }
    return out;
  }

  // ----- Presets -----

  async presets() {
    const { results } = await this.d.db.prepare("SELECT name, preset_id, created_at FROM meet_preset WHERE company_id = ? AND env = ? ORDER BY name").bind(this.c.companyId, this.c.env).all<any>();
    return { shared: [...SHARED_PRESETS], own: (results || []).map((r) => ({ name: r.name, id: r.preset_id, createdAt: r.created_at })) };
  }

  private async ownPreset(name: unknown): Promise<{ id: string; name: string } | null> {
    if (typeof name !== "string") throw new MeetError(400, "Give the preset's name.");
    if ((SHARED_PRESETS as readonly string[]).includes(name)) return null;
    const r = await this.d.db.prepare("SELECT preset_id FROM meet_preset WHERE company_id = ? AND env = ? AND name = ?").bind(this.c.companyId, this.c.env, name).first<{ preset_id: string }>();
    if (!r) throw new MeetError(404, `There is no preset "${String(name).slice(0, 40)}" (presets()).`);
    return { id: r.preset_id, name };
  }

  private renameOut(data: any, name: string) {
    return data && typeof data === "object" ? { ...data, name } : data;
  }

  /** Live captions (permissions.transcription_enabled) are RealtimeKit's
   *  speech to text, run by Cloudflare outside the EU: in an EU company only
   *  after the founder's yes (outside-eu.ts). Unread: refused too. */
  private async captionsAllowed(preset: unknown) {
    if ((preset as any)?.permissions?.transcription_enabled !== true) return;
    let no: string | null;
    try {
      no = await outsideEuRefusalStrict(this.d.db, this.c.companyId, "ai");
    } catch {
      throw new MeetError(503, "Live captions: the company's settings couldn't be read. Try again in a minute.");
    }
    if (no) throw new MeetError(403, `${no} Live captions are speech to text, run by Cloudflare.`);
  }

  async getPreset(name: unknown) {
    const own = await this.ownPreset(name);
    if (own) return this.renameOut(rtkData(await this.rtk()("GET", `/presets/${own.id}`), "The preset"), own.name);
    const list = rtkData(await this.rtk()("GET", "/presets", undefined, { per_page: "100" }), "The presets");
    const shared = (Array.isArray(list) ? list : []).find((p: any) => p?.name === name);
    if (!shared?.id) throw new MeetError(404, `The preset "${name}" isn't set up.`);
    return rtkData(await this.rtk()("GET", `/presets/${shared.id}`), "The preset");
  }

  /** A company's own preset: { config, permissions, ui } as RealtimeKit's
   *  Create Preset takes them (name is ours, without the prefix). */
  async createPreset(name: unknown, preset: unknown) {
    const rtk = this.rtk();
    if (typeof name !== "string" || !PRESET_NAME.test(name) || (SHARED_PRESETS as readonly string[]).includes(name)) {
      throw new MeetError(400, "A preset's name: lowercase letters, digits, _ and -, at most 40, not one of the shared ones.");
    }
    if (!preset || typeof preset !== "object" || Array.isArray(preset)) throw new MeetError(400, "Give the preset as { config, permissions, ui }.");
    const why = presetBlockReason(preset);
    if (why) throw new MeetError(400, why);
    const extra = Object.keys(preset).filter((k) => !["config", "permissions", "ui"].includes(k));
    if (extra.length) throw new MeetError(400, `${extra[0]} isn't allowed in a preset: config, permissions, ui.`);
    await this.captionsAllowed(preset);
    const n = await this.d.db.prepare("SELECT COUNT(*) AS n FROM meet_preset WHERE company_id = ? AND env = ?").bind(this.c.companyId, this.c.env).first<{ n: number }>();
    if ((Number(n?.n) || 0) >= MEET_LIMITS.ownPresets) throw new MeetError(429, `The company has ${MEET_LIMITS.ownPresets} presets, the most: delete one first.`);
    if (await this.d.db.prepare("SELECT 1 AS x FROM meet_preset WHERE company_id = ? AND env = ? AND name = ?").bind(this.c.companyId, this.c.env, name).first()) throw new MeetError(409, `The preset "${name}" exists: updatePreset changes it.`);
    const data = rtkData(await rtk("POST", "/presets", { ...(preset as object), name: (await presetPrefix(this.c.companyId, this.c.env)) + name }), "Making the preset");
    const id = String(data?.id || "");
    if (!ANY_ID.test(id)) throw new MeetError(502, "Making the preset: RealtimeKit's answer had no id.");
    const captions = (preset as any).permissions?.transcription_enabled === true ? 1 : 0;
    await this.d.db.prepare("INSERT INTO meet_preset (preset_id, company_id, env, name, captions, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, this.c.companyId, this.c.env, name, captions, new Date(this.now).toISOString()).run();
    return this.renameOut(data, name);
  }

  async updatePreset(name: unknown, patch: unknown) {
    const own = await this.ownPreset(name);
    if (!own) throw new MeetError(403, `The shared preset "${name}" can't be changed: make your own (createPreset).`);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new MeetError(400, "Give the changes as { config, permissions, ui }.");
    const extra = Object.keys(patch).filter((k) => !["config", "permissions", "ui"].includes(k));
    if (extra.length) throw new MeetError(400, `${extra[0]} isn't allowed in a preset: config, permissions, ui.`);
    const why = presetBlockReason(patch);
    if (why) throw new MeetError(400, why);
    await this.captionsAllowed(patch);
    const data = rtkData(await this.rtk()("PATCH", `/presets/${own.id}`, patch), "Updating the preset");
    const t = (patch as any).permissions?.transcription_enabled;
    if (typeof t === "boolean") await this.d.db.prepare("UPDATE meet_preset SET captions = ? WHERE preset_id = ?").bind(t ? 1 : 0, own.id).run();
    // Turned on: everyone added with this preset is billed for captions
    // from now on, also if it is turned off again before they leave
    if (t === true) {
      await this.d.db
        .prepare("UPDATE meet_participant SET captions = 1 WHERE company_id = ? AND preset = ? AND meeting_id IN (SELECT id FROM meet_meeting WHERE company_id = ? AND env = ?)")
        .bind(this.c.companyId, own.name, this.c.companyId, this.c.env)
        .run();
    }
    return this.renameOut(data, own.name);
  }

  async deletePreset(name: unknown) {
    const own = await this.ownPreset(name);
    if (!own) throw new MeetError(403, `The shared preset "${name}" can't be deleted.`);
    rtkData(await this.rtk()("DELETE", `/presets/${own.id}`), "Deleting the preset");
    await this.d.db.prepare("DELETE FROM meet_preset WHERE preset_id = ?").bind(own.id).run();
    return { deleted: own.name };
  }

  // ----- Files we kept (meet-events.ts) -----

  async files(meetingId: unknown) {
    const row = await this.own(meetingId);
    const { results } = await this.d.db
      .prepare("SELECT name, kind, status, size, note, session_id, expires_at, created_at FROM meet_file WHERE meeting_id = ? AND company_id = ? ORDER BY created_at")
      .bind(row.id, this.c.companyId)
      .all<any>();
    return {
      files: (results || []).map((r) => ({
        name: r.name,
        kind: r.kind,
        status: r.status,
        size: r.size,
        sessionId: r.session_id,
        ...(r.note ? { note: r.note } : {}),
        ...(r.expires_at ? { deletedAfter: r.expires_at } : {}),
        path: `meetings/${row.id}/${r.name}`
      }))
    };
  }

  /** One stored file: { body, contentType, size }, or null. */
  async file(meetingId: unknown, name: unknown) {
    const row = await this.own(meetingId);
    if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,200}(\/[A-Za-z0-9._-]{1,200})?$/.test(name)) throw new MeetError(400, "Give the file's name (files() lists them).");
    const known = await this.d.db.prepare("SELECT status FROM meet_file WHERE meeting_id = ? AND name = ?").bind(row.id, name).first<{ status: string }>();
    if (!known || known.status !== "stored") return null;
    if (!this.d.files) throw new MeetError(503, "Files aren't available here.");
    const f = new ScopedFiles({ bucket: this.d.files, db: this.d.db, companyId: this.c.companyId, tier: this.c.tier === "paid" ? "paid" : "free", scope: { kind: "company" } });
    try {
      const got = await f.get(`meetings/${row.id}/${name}`);
      return got ? { body: got.body, contentType: got.contentType, size: got.size } : null;
    } catch (e) {
      if (e instanceof FilesError) throw new MeetError(e.status, e.message);
      throw e;
    }
  }

  /** Who is in a meeting's call now (joined, not left: from RealtimeKit's
   *  events), by the ids the app gave them. Empty: nobody, or no event yet. */
  async inCall(meetingId: unknown) {
    const row = await this.own(meetingId);
    const { results } = await this.d.db.prepare("SELECT custom_id, joined_at FROM meet_presence WHERE meeting_id = ? AND left_at IS NULL ORDER BY joined_at LIMIT 100").bind(row.id).all<{ custom_id: string | null; joined_at: number }>();
    return { people: (results || []).map((r) => ({ customParticipantId: r.custom_id, joinedAt: new Date(Number(r.joined_at)).toISOString() })) };
  }

  /** Today's minutes and the limits, for the app's own screens. */
  async usage() {
    const m = await minutesToday(this.d.db, this.c.companyId, this.now);
    return {
      minutesToday: m.counted + m.live,
      dailyMinutes: MEET_LIMITS.dailyMinutes,
      peopleInCalls: m.people,
      maxParticipants: MEET_LIMITS.participants[this.c.env],
      tokenHours: MEET_LIMITS.tokenHours,
      recordingMaxSeconds: MEET_LIMITS.recordingMaxSeconds
    };
  }
}

// ---------- env.MEET ----------

export interface AppMeetProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

/** env.MEET of a worker app. Errors reach the app as a plain Error with
 *  our words (the template matches on them: "is full", "daily limit"). */
export class AppMeet extends WorkerEntrypoint<Env, AppMeetProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  #proxy(): MeetProxy {
    const p = (this.ctx.props || {}) as Partial<AppMeetProps>;
    if (!p.companyId || !p.app || (p.env !== "preview" && p.env !== "production")) throw new MeetError(503, "Calls aren't available for this app.");
    return new MeetProxy({ rtk: rtkClient(this.env), db: this.env.DB, files: this.env.FILES }, { companyId: p.companyId, app: p.app, env: p.env, tier: p.tier === "paid" ? "paid" : "free" });
  }
  async #run<T>(fn: (m: MeetProxy) => Promise<T>): Promise<T> {
    try {
      const m = this.#proxy();
      // RealtimeKit's API limit is the platform's, shared by every company
      // (and counts toward Cloudflare's per-token API limit): a burst limit
      // per company (MEET_RATE, MEET_LIMITS.callsPerMinute)
      const companyId = String((this.ctx.props as Partial<AppMeetProps>)?.companyId || "");
      if (this.env.MEET_RATE && !(await this.env.MEET_RATE.limit({ key: companyId }).catch(() => ({ success: true }))).success) {
        throw new MeetError(429, `Too many calls to env.MEET (at most ${MEET_LIMITS.callsPerMinute} a minute per company). Wait a minute; keep meetings and tokens instead of asking again.`);
      }
      return await fn(m);
    } catch (e) {
      if (e instanceof MeetError) throw new Error(e.message);
      console.error("app meet failed", String((e as Error)?.stack || e).slice(0, 300));
      throw new Error("Calls: something went wrong. Try again.");
    }
  }
  createMeeting(o?: unknown) {
    return this.#run((m) => m.createMeeting(o));
  }
  getMeeting(id: string) {
    return this.#run((m) => m.getMeeting(id));
  }
  listMeetings(o?: unknown) {
    return this.#run((m) => m.listMeetings(o));
  }
  updateMeeting(id: string, o: unknown) {
    return this.#run((m) => m.updateMeeting(id, o));
  }
  replaceMeeting(id: string, o: unknown) {
    return this.#run((m) => m.updateMeeting(id, o, true));
  }
  addParticipant(id: string, o: unknown) {
    return this.#run((m) => m.addParticipant(id, o));
  }
  listParticipants(id: string) {
    return this.#run((m) => m.listParticipants(id));
  }
  getParticipant(id: string, pid: string) {
    return this.#run((m) => m.getParticipant(id, pid));
  }
  updateParticipant(id: string, pid: string, o: unknown) {
    return this.#run((m) => m.updateParticipant(id, pid, o));
  }
  deleteParticipant(id: string, pid: string) {
    return this.#run((m) => m.deleteParticipant(id, pid));
  }
  refreshToken(id: string, pid: string) {
    return this.#run((m) => m.refreshToken(id, pid));
  }
  revokeToken(id: string, pid: string, token: string) {
    return this.#run((m) => m.revokeToken(id, pid, token));
  }
  activeSession(id: string) {
    return this.#run((m) => m.activeSession(id));
  }
  kick(id: string, o: unknown) {
    return this.#run((m) => m.kick(id, o));
  }
  kickAll(id: string) {
    return this.#run((m) => m.kickAll(id));
  }
  mute(id: string, o: unknown) {
    return this.#run((m) => m.mute(id, o));
  }
  muteAll(id: string, o?: unknown) {
    return this.#run((m) => m.muteAll(id, o));
  }
  createPoll(id: string, o: unknown) {
    return this.#run((m) => m.createPoll(id, o));
  }
  startRecording(id: string, o?: unknown) {
    return this.#run((m) => m.startRecording(id, o));
  }
  startTrackRecording(id: string, o?: unknown) {
    return this.#run((m) => m.startTrackRecording(id, o));
  }
  recordings(id: string) {
    return this.#run((m) => m.recordings(id));
  }
  activeRecording(id: string) {
    return this.#run((m) => m.activeRecording(id));
  }
  recording(rid: string) {
    return this.#run((m) => m.recording(rid));
  }
  stopRecording(rid: string) {
    return this.#run((m) => m.stopRecording(rid));
  }
  pauseRecording(rid: string) {
    return this.#run((m) => m.pauseRecording(rid));
  }
  resumeRecording(rid: string) {
    return this.#run((m) => m.resumeRecording(rid));
  }
  sessions(id: string) {
    return this.#run((m) => m.sessions(id));
  }
  session(sid: string) {
    return this.#run((m) => m.session(sid));
  }
  sessionParticipants(sid: string) {
    return this.#run((m) => m.sessionParticipants(sid));
  }
  sessionChat(sid: string) {
    return this.#run((m) => m.sessionChat(sid));
  }
  transcript(sid: string) {
    return this.#run((m) => m.transcript(sid));
  }
  summary(sid: string) {
    return this.#run((m) => m.summary(sid));
  }
  generateSummary(sid: string) {
    return this.#run((m) => m.generateSummary(sid));
  }
  presets() {
    return this.#run((m) => m.presets());
  }
  getPreset(name: string) {
    return this.#run((m) => m.getPreset(name));
  }
  createPreset(name: string, p: unknown) {
    return this.#run((m) => m.createPreset(name, p));
  }
  updatePreset(name: string, p: unknown) {
    return this.#run((m) => m.updatePreset(name, p));
  }
  deletePreset(name: string) {
    return this.#run((m) => m.deletePreset(name));
  }
  files(id: string) {
    return this.#run((m) => m.files(id));
  }
  file(id: string, name: string) {
    return this.#run((m) => m.file(id, name));
  }
  inCall(id: string) {
    return this.#run((m) => m.inCall(id));
  }
  usage() {
    return this.#run((m) => m.usage());
  }
}
