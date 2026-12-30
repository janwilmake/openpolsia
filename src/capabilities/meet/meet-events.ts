// RealtimeKit's webhooks for the meetings of all companies (meet.ts), at
// MEET_WEBHOOK_PATH on the platform's own host (one registration for the
// RealtimeKit app; events: MEET_EVENTS):
//
// 1. The body's RSA signature (rtk-signature) is checked with RealtimeKit's
//    public key (MEET_PUBLIC_KEY_URL, cached an hour). Each delivery id
//    (rtk-uuid) is kept once (meet_event): a repeat changes nothing.
// 2. The meeting must be one made through env.MEET (meet_meeting); others
//    are answered 200 and dropped.
// 3. What it means for the company: who is in a call (meet_presence), the
//    minutes when someone leaves (usage meet_minutes, and live captions
//    where they were on), a recording's minutes when it is
//    uploaded (meet_recording_minutes), the day's minutes (D1 daily_cap
//    meet_min:<company>; over MEET_LIMITS.dailyMinutes, every call of the
//    company is ended), people over a meeting's limit removed at once.
// 4. Files: recordings are copied into the company's files (R2,
//    meetings/<meeting id>/...; meet_file), by the cron when not at once,
//    and deleted after MEET_LIMITS.fileRetentionDays. With transcription on,
//    the cron writes out each recording (meet-transcribe.ts) and, after the
//    call, the summary; those stay. RealtimeKit's own transcripts cover the
//    whole call, also what was said before recording: they are switched off
//    there, and one that comes all the same is dropped unread.
// 5. Notes: a meeting with notes gets a company document (the company DO's
//    meetNotes) once a transcript is in, again with the summary.
// 6. The event goes to the app that made the meeting, at its webhook path
//    ("meet": {"webhook": "/path"}), signed with its MEET_WEBHOOK_SECRET
//    (meet.ts meetSignature); a failure is tried again by the cron
//    (MEET_DELIVERY_TRIES). RealtimeKit always gets 200 once the event is
//    taken: its retries slow down for the whole address, so one broken app
//    mustn't slow every company's.

import type { Env } from "../../platform/types";
import type { AppEnv } from "../hosting/app-serve";
import { addDailyAmount, capDay } from "../../platform/caps";
import { companySink } from "../../platform/usage";
import { pricingV3BillingStart } from "../../platform/pricing";
import { hostBlockReason, readCapped } from "../../platform/net-guard";
import { ScopedFiles, FilesError, maxFileBytes, sizeLabel } from "../files/files";
import { MEET_LIMITS, minutesToday, liveInMeeting, queueSummary, rtkClient, sessionFolder, type MeetingRow, type RtkCall } from "./meet";
import { NOVA, TranscribeError, fixNames, summarize, transcribeAudio, transcriptCsv, writeFollowUp, type MeetAi, type SpokenLine, type SummaryOptions } from "./meet-transcribe";
import { companyDo } from "../../platform/company-region";
import { outsideEuRefusalStrict } from "../../platform/outside-eu";

export const MEET_WEBHOOK_PATH = "/webhooks/realtimekit";
export const MEET_PUBLIC_KEY_URL = "https://api.realtime.cloudflare.com/.well-known/webhooks.json";
/** The events the platform's registration asks for */
export const MEET_EVENTS = [
  "meeting.started",
  "meeting.ended",
  "meeting.participantJoined",
  "meeting.participantLeft",
  "meeting.chatSynced",
  "recording.statusUpdate"
] as const;
/** RealtimeKit's whole-call transcript and summary: never taken. The app
 *  gets an event of the same name from us when ours is stored. */
const RTK_WHOLE_CALL = ["meeting.transcript", "meeting.summary"];
/** Tries to hand one event to the app (the first, then the cron's) */
export const MEET_DELIVERY_TRIES = 6;
const MAX_BODY = 256 * 1024;
/** A presence with no leave after this long is closed (a lost webhook) */
const STALE_PRESENCE_MS = 36 * 3600_000;
/** A recording with no end after this long no longer holds up the summary */
const STALE_RECORDING_MS = 24 * 3600_000;
/** One transcript or summary is claimed for this long (the cron runs every
 *  15 minutes and may take as long) */
const CLAIM_MS = 20 * 60_000;
/** No new transcript or summary is started this long into a cron run */
const AI_RUN_MS = 8 * 60_000;
/** Transcripts and summaries read into memory to write the notes */
const MAX_TEXT_BYTES = 5 * 1024 * 1024;

// ---------- The signature ----------

let keyCache: { pem: string; at: number } | null = null;

async function publicKeyPem(fetcher: typeof fetch = fetch): Promise<string | null> {
  if (keyCache && Date.now() - keyCache.at < 3600_000) return keyCache.pem;
  try {
    const r = await fetcher(MEET_PUBLIC_KEY_URL, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return keyCache?.pem ?? null;
    const j = (await r.json()) as { data?: { publicKey?: string } };
    const pem = String(j?.data?.publicKey || "");
    if (!pem) return keyCache?.pem ?? null;
    keyCache = { pem, at: Date.now() };
    return pem;
  } catch {
    return keyCache?.pem ?? null;
  }
}

/** Forget the cached key (tests). */
export function resetMeetKeyCache() {
  keyCache = null;
}

const b64bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Whether rtk-signature is RealtimeKit's RSA-SHA256 signature of the raw body. */
export async function verifyRtkSignature(body: ArrayBuffer, signature: string | null, fetcher?: typeof fetch): Promise<boolean> {
  if (!signature || signature.length > 2048) return false;
  const pem = await publicKeyPem(fetcher);
  if (!pem) return false;
  try {
    const der = pem.replace(/\\n/g, "").replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "");
    const key = await crypto.subtle.importKey("spki", b64bytes(der), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64bytes(signature.trim()), body);
  } catch {
    return false;
  }
}

// ---------- Where an event belongs ----------

/** The meeting id an event is about. */
export function eventMeetingId(p: any): string {
  return String(p?.meeting?.id || p?.meetingId || p?.recording?.meetingId || p?.recording?.meeting_id || "").toLowerCase();
}
export function eventSessionId(p: any): string {
  return String(p?.meeting?.sessionId || p?.sessionId || p?.recording?.roomUUID || p?.recording?.session_id || "");
}

/** The company DO of a company, with the RPC methods meet uses. */
export interface MeetCompanyStub {
  appEdgeReport(report: { requests: number; logs: never[]; errors: never[]; hits: never[]; usage: { app: string; env: "production"; m: Record<string, number> }[]; id: string }): Promise<unknown>;
  meetDeliver(app: string, env: AppEnv, payload: string, eventId?: string): Promise<{ status: number; error?: string; unwanted?: boolean }>;
  meetNotes(input: MeetNotesInput): Promise<{ title?: string; card?: string; error?: string }>;
}

export interface MeetNotesInput {
  meetingId: string;
  sessionId: string;
  env: AppEnv;
  title: string;
  /** The notes document of this session, when it was written before */
  doc: string | null;
  startedAt: string | null;
  minutes: number;
  people: string[];
  transcript: string | null;
  summary: string | null;
  /** text: the email (meet-transcribe.ts writeFollowUp); "": nobody to follow
   *  up with was heard, so no draft; none: it couldn't be written, a thank-you */
  followUp: { email: string; name?: string; text?: string } | null;
  files: string[];
}

export interface MeetEventDeps {
  env: Env;
  rtk: RtkCall | null;
  company: (companyId: string) => MeetCompanyStub;
  waitUntil: (p: Promise<unknown>) => void;
  now?: () => number;
  fetcher?: typeof fetch;
  /** A download that sends nothing this long is given up (checks: shorter) */
  idleMs?: number;
}

export function meetEventDeps(env: Env, waitUntil: (p: Promise<unknown>) => void): MeetEventDeps {
  return {
    env,
    rtk: rtkClient(env),
    company: (id) => companyDo(env, id) as unknown as MeetCompanyStub,
    waitUntil
  };
}

// ---------- Metering ----------

const minutesOf = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

/** Usage for the company's monthly budget, once per id (the company DO
 *  keeps report ids; D1 keeps the event once before this). */
async function meter(d: MeetEventDeps, row: MeetingRow, m: Record<string, number>, id: string) {
  const amounts = Object.fromEntries(Object.entries(m).filter(([, n]) => n > 0));
  if (!Object.keys(amounts).length) return;
  await d.company(row.company_id).appEdgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: row.app, env: "production", m: amounts }], id: `meet:${id}` });
}

/** Over the day's minutes: every call of the company in progress ends. */
const lastEnded = new Map<string, number>();

export async function enforceDailyMinutes(d: MeetEventDeps, companyId: string): Promise<boolean> {
  const db = d.env.DB;
  const now = (d.now || Date.now)();
  const m = await minutesToday(db, companyId, now);
  if (m.counted + m.live < MEET_LIMITS.dailyMinutes) return false;
  // RealtimeKit's API limit is shared by every company: the calls of one
  // company are ended at most once a minute (per isolate; the cron again)
  if (now - (lastEnded.get(companyId) || 0) < 60_000) return true;
  lastEnded.set(companyId, now);
  if (lastEnded.size > 1000) lastEnded.clear();
  const { results } = await db.prepare("SELECT DISTINCT meeting_id FROM meet_presence WHERE company_id = ? AND left_at IS NULL").bind(companyId).all<{ meeting_id: string }>();
  for (const r of results || []) {
    try {
      if (!d.rtk) break;
      // The people in it lose their participant (and so every token of
      // theirs: a kicked person could come back with a token of the day);
      // then the call ends for everyone
      const people = await db
        .prepare("SELECT DISTINCT p.participant_id FROM meet_presence s JOIN meet_participant p ON p.meeting_id = s.meeting_id AND p.custom_id = s.custom_id WHERE s.meeting_id = ? AND s.left_at IS NULL LIMIT 50")
        .bind(r.meeting_id)
        .all<{ participant_id: string }>();
      for (const p of people.results || []) await d.rtk("DELETE", `/meetings/${r.meeting_id}/participants/${p.participant_id}`).catch(() => null);
      await d.rtk("POST", `/meetings/${r.meeting_id}/active-session/kick-all`, {});
    } catch (e) {
      console.error("meet: ending a call failed", String(e).slice(0, 200));
    }
  }
  if ((results || []).length) console.log(JSON.stringify({ meet_daily_minutes_reached: companyId, calls: results!.length }));
  return true;
}

// ---------- One event ----------

async function onJoined(d: MeetEventDeps, row: MeetingRow, p: any) {
  const db = d.env.DB;
  const peer = String(p?.participant?.peerId || "");
  if (!peer) return;
  const joined = Date.parse(p?.participant?.joinedAt) || (d.now || Date.now)();
  const custom = String(p?.participant?.customParticipantId || p?.participant?.clientSpecificId || "");
  await db
    .prepare("INSERT OR IGNORE INTO meet_presence (peer_id, meeting_id, company_id, session_id, custom_id, joined_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(peer, row.id, row.company_id, eventSessionId(p) || null, custom || null, joined)
    .run();
  // More people than the meeting allows: the newest goes
  if ((await liveInMeeting(db, row.id)) > row.max_participants && d.rtk && custom) {
    await d.rtk("POST", `/meetings/${row.id}/active-session/kick`, { custom_participant_ids: [custom] }).catch(() => null);
  }
  // Over the day's minutes: the newcomer goes at once (the sweep of every
  // call runs at most once a minute)
  if ((await enforceDailyMinutes(d, row.company_id)) && d.rtk && custom) {
    const p = await db.prepare("SELECT participant_id FROM meet_participant WHERE meeting_id = ? AND custom_id = ?").bind(row.id, custom).first<{ participant_id: string }>();
    if (p) await d.rtk("DELETE", `/meetings/${row.id}/participants/${p.participant_id}`).catch(() => null);
    await d.rtk("POST", `/meetings/${row.id}/active-session/kick`, { custom_participant_ids: [custom] }).catch(() => null);
  }
}

async function onLeft(d: MeetEventDeps, row: MeetingRow, p: any) {
  const db = d.env.DB;
  const peer = String(p?.participant?.peerId || "");
  if (!peer) return;
  const now = (d.now || Date.now)();
  const left = Date.parse(p?.participant?.leftAt) || now;
  const joinedSaid = Date.parse(p?.participant?.joinedAt);
  const custom = String(p?.participant?.customParticipantId || p?.participant?.clientSpecificId || "");
  // A joined event that never came: the leave brings its own join time
  await db
    .prepare("INSERT OR IGNORE INTO meet_presence (peer_id, meeting_id, company_id, session_id, custom_id, joined_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(peer, row.id, row.company_id, eventSessionId(p) || null, custom || null, Number.isFinite(joinedSaid) ? joinedSaid : left)
    .run();
  await closePresence(d, row, peer, left);
  await enforceDailyMinutes(d, row.company_id);
}

/** A person's minutes, once: metered first (the company DO keeps each
 *  report id, so a retry after a failure meters nothing twice), then the
 *  presence is closed and the day's count raised by whoever closes it. */
async function closePresence(d: MeetEventDeps, row: MeetingRow, peer: string, left: number): Promise<void> {
  const db = d.env.DB;
  const open = await db.prepare("SELECT joined_at, custom_id FROM meet_presence WHERE peer_id = ? AND left_at IS NULL").bind(peer).first<{ joined_at: number; custom_id: string | null }>();
  if (!open) return;
  const minutes = minutesOf(Math.max(0, left - Number(open.joined_at)));
  // Live captions: the participant's preset had them when added, or has them now
  const who = open.custom_id
    ? await db
        .prepare("SELECT p.captions AS captions, COALESCE(s.captions, 0) AS now FROM meet_participant p LEFT JOIN meet_preset s ON s.company_id = p.company_id AND s.env = ? AND s.name = p.preset WHERE p.meeting_id = ? AND p.custom_id = ?")
        .bind(row.env, row.id, open.custom_id)
        .first<{ captions: number; now: number }>()
    : null;
  await meter(d, row, { meet_minutes: minutes, meet_caption_minutes: who?.captions || who?.now ? minutes : 0 }, `left:${peer}`);
  const closed = await db.prepare("UPDATE meet_presence SET left_at = ? WHERE peer_id = ? AND left_at IS NULL RETURNING peer_id").bind(left, peer).first();
  if (closed) await addDailyAmount(db, `meet_min:${row.company_id}`, minutes, capDay(left));
}

/** A transcript's minutes, once per recording. Recorded from the notice's
 *  date on (PRICING_V3_BILLING_FROM): the recorded minutes, however many
 *  people, at the price of the model that wrote them. Before it, and while it is unset: those of everyone in the call
 *  meanwhile (the old price, usage.ts MEET_LIST_PRICES). */
async function meterTranscript(d: MeetEventDeps, row: MeetingRow, rec: RecordingRow, model: string) {
  const from = Number(rec.started_at) || 0;
  const to = Math.min(Number(rec.stopped_at) || (d.now || Date.now)(), Number(rec.off_at) || Infinity);
  const recorded = Number(rec.seconds) * 1000 || Infinity; // pauses aren't billed
  if (from >= pricingV3BillingStart(d.env)) {
    // Neither its end nor its length known: nothing, as for its recording
    // minutes (the old price stops at when people left, this one can't)
    const known = rec.stopped_at || rec.seconds || rec.off_at;
    const ms = known ? Math.min(to - from, recorded) : 0;
    return meter(d, row, { [model === NOVA ? "meet_transcribed_minutes" : "meet_transcribed_other_minutes"]: ms > 0 ? minutesOf(ms) : 0 }, `transcript:${rec.recording_id}`);
  }
  const { results } = await d.env.DB.prepare("SELECT joined_at, left_at FROM meet_presence WHERE meeting_id = ? AND session_id = ?").bind(row.id, rec.session_id).all<{ joined_at: number; left_at: number | null }>();
  const minutes = (results || []).reduce((a, r) => {
    const ms = Math.min(Math.min(Number(r.left_at) || to, to) - Math.max(Number(r.joined_at), from), recorded);
    return ms > 0 ? a + minutesOf(ms) : a;
  }, 0);
  await meter(d, row, { meet_transcript_minutes: minutes }, `transcript:${rec.recording_id}`);
}

interface RecordingRow {
  recording_id: string;
  session_id: string | null;
  started_at: number | null;
  stopped_at: number | null;
  off_at: number | null;
  seconds: number | null;
  summarize: number;
}

/** The file name of a download, from what the event says. */
function fileName(kind: string, id: string, url: string, fallbackExt: string): string {
  let ext = fallbackExt;
  try {
    const m = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname);
    if (m && ["mp4", "webm", "mp3", "m4a", "aac", "ogg", "wav", "csv", "json", "txt", "md", "vtt", "srt", "tar"].includes(m[1].toLowerCase())) ext = m[1].toLowerCase();
  } catch {}
  return `${kind}-${id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60)}.${ext}`;
}

async function queueFile(d: MeetEventDeps, row: MeetingRow, sessionId: string, name: string, kind: string, url: string) {
  if (!/^https:\/\//i.test(url)) return;
  const now = new Date((d.now || Date.now)()).toISOString();
  const full = sessionId ? `${sessionFolder(sessionId)}/${name}` : name;
  await d.env.DB
    .prepare(
      `INSERT OR IGNORE INTO meet_file (key, meeting_id, company_id, session_id, name, kind, source_url, status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
    )
    .bind(`${row.id}/${full}`, row.id, row.company_id, sessionId || null, full, kind, url.slice(0, 4000), now)
    .run();
}

async function onRecording(d: MeetEventDeps, row: MeetingRow, p: any) {
  const r = p?.recording || {};
  const id = String(r.id || r.recordingId || "");
  if (!id) return;
  const db = d.env.DB;
  const session = eventSessionId(p);
  const ms = (v: unknown) => Date.parse(String(v || "")) || null;
  await db.prepare("INSERT OR IGNORE INTO meet_recording (recording_id, meeting_id, company_id, metered, created_at) VALUES (?, ?, ?, 0, ?)").bind(id, row.id, row.company_id, new Date((d.now || Date.now)()).toISOString()).run();
  // Transcription on at any moment while it records: it is written out. Not
  // when it came on after the stop (status '': no earlier event was seen)
  const live = ["INVOKED", "RECORDING", "PAUSED"].includes(String(r.status)) ? 1 : 0;
  await db
    .prepare(
      `UPDATE meet_recording SET status = CASE WHEN status IN ('UPLOADED', 'ERRORED') THEN status ELSE ? END, session_id = COALESCE(session_id, ?),
       started_at = COALESCE(?, started_at), stopped_at = COALESCE(?, stopped_at), seconds = COALESCE(?, seconds),
       transcribe = CASE WHEN status = '' OR ? THEN MAX(transcribe, ?) ELSE transcribe END, summarize = CASE WHEN status = '' OR ? THEN MAX(summarize, ?) ELSE summarize END WHERE recording_id = ?`
    )
    .bind(String(r.status || "").slice(0, 20), session || null, ms(r.startedTime), ms(r.stoppedTime), Math.ceil(Number(r.recordingDuration)) || null, live, row.transcribe ? 1 : 0, live, row.summarize ? 1 : 0, id)
    .run();
  if (r.status !== "UPLOADED") return;
  const known = await db.prepare("SELECT metered, transcribe FROM meet_recording WHERE recording_id = ?").bind(id).first<{ metered: number; transcribe: number }>();
  if (!known?.metered) {
    // Metered first (the report id makes a retry safe), then marked
    const seconds = Number(r.recordingDuration) || (Date.parse(r.stoppedTime) - Date.parse(r.startedTime)) / 1000 || 0;
    if (seconds > 0) await meter(d, row, { meet_recording_minutes: minutesOf(seconds * 1000) }, `rec:${id}`);
    await db.prepare("UPDATE meet_recording SET metered = 1 WHERE recording_id = ?").bind(id).run();
  }
  // Composite: a video and its audio; track recordings: one webm per person
  const urls = r.downloadUrl ?? r.download_url;
  if (typeof urls === "string") await queueFile(d, row, session, fileName("recording", id, urls, "mp4"), "video", urls);
  else if (Array.isArray(urls)) {
    let n = 0;
    for (const layer of urls) {
      for (const [file, v] of Object.entries((layer?.download_urls || {}) as Record<string, any>)) {
        const u = String(v?.download_url || "");
        if (u && n < 50) await queueFile(d, row, session, `track-${id.slice(0, 36)}-${String(file).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 120)}`, "audio", u), n++;
      }
    }
  }
  const audio = r.audioDownloadUrl ?? r.audio_download_url;
  if (typeof audio === "string") await queueFile(d, row, session, fileName("recording", id, audio, "mp3"), "audio", audio);
  // Written out by the cron, from the sound alone when there is such a file
  const spoken = typeof audio === "string" ? audio : typeof urls === "string" ? urls : "";
  if (known?.transcribe && session && spoken) await queueFile(d, row, session, `transcript-${id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60)}.csv`, "transcript", spoken);
}

async function noteSession(d: MeetEventDeps, row: MeetingRow, p: any) {
  const s = eventSessionId(p);
  if (!s) return;
  const startedAt = p?.meeting?.startedAt || p?.startedAt || null;
  await d.env.DB.prepare("INSERT OR IGNORE INTO meet_session (session_id, meeting_id, company_id, started_at) VALUES (?, ?, ?, ?)").bind(s, row.id, row.company_id, startedAt).run();
  if (p?.event === "meeting.ended") await d.env.DB.prepare("UPDATE meet_session SET ended_at = ? WHERE session_id = ?").bind(p?.meeting?.endedAt || new Date().toISOString(), s).run();
}

/** What an event does for the platform (idempotent per step). */
async function processEvent(d: MeetEventDeps, row: MeetingRow, p: any) {
  const type = String(p?.event || "");
  await noteSession(d, row, p);
  if (type === "meeting.participantJoined") await onJoined(d, row, p);
  else if (type === "meeting.participantLeft") await onLeft(d, row, p);
  else if (type === "recording.statusUpdate") await onRecording(d, row, p);
}

// ---------- The webhook ----------

export async function handleMeetWebhook(request: Request, d: MeetEventDeps): Promise<Response> {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY) return new Response("Too large", { status: 413 });
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCapped(request, MAX_BODY);
  } catch {
    return new Response("Too large", { status: 413 });
  }
  if (!(await verifyRtkSignature(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer, request.headers.get("rtk-signature"), d.fetcher))) {
    return new Response("Invalid signature", { status: 401 });
  }
  const text = new TextDecoder().decode(raw);
  let p: any;
  try {
    p = JSON.parse(text);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const type = String(p?.event || "").slice(0, 60);
  const meetingId = eventMeetingId(p);
  const db = d.env.DB;
  const row = meetingId ? await db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(meetingId).first<MeetingRow>() : null;
  if (!row) return Response.json({ ok: true, ignored: "not a meeting of ours" });
  if (RTK_WHOLE_CALL.includes(type)) return Response.json({ ok: true, ignored: "it covers the whole call, not only the recording" });
  const uuid = String(request.headers.get("rtk-uuid") || "").slice(0, 100) || (await sha256Hex(text));
  const now = new Date((d.now || Date.now)()).toISOString();
  // Once per delivery id; processed: what it did for the platform is done
  const fresh = await db
    .prepare("INSERT OR IGNORE INTO meet_event (id, company_id, meeting_id, type, payload, processed, delivered, attempts, received_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?) RETURNING id")
    .bind(uuid, row.company_id, row.id, type, text, now)
    .first();
  if (!fresh) {
    const seen = await db.prepare("SELECT processed FROM meet_event WHERE id = ?").bind(uuid).first<{ processed: number }>();
    if (seen?.processed) return Response.json({ ok: true, repeat: true });
  }
  try {
    await processEvent(d, row, p);
    await db.prepare("UPDATE meet_event SET processed = 1 WHERE id = ?").bind(uuid).run();
  } catch (e) {
    console.error("meet: event not processed", type, String((e as Error)?.stack || e).slice(0, 300));
    return new Response("Try again", { status: 500 });
  }
  d.waitUntil(
    (async () => {
      await deliverEvent(d, uuid).catch((e) => console.error("meet: delivery failed", String(e).slice(0, 200)));
      // (large ones wait for the cron: copyOne)
      await copyPendingFiles(d, { meetingId: row.id, max: 10, smallOnly: true }).catch((e) => console.error("meet: file copy failed", String(e).slice(0, 200)));
    })()
  );
  return Response.json({ ok: true });
}

async function sha256Hex(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- To the app ----------

const backoffMs = (attempts: number) => Math.min(5 * 60_000 * 2 ** attempts, 6 * 3600_000);

/** Hand one stored event to the app that made its meeting. */
export async function deliverEvent(d: MeetEventDeps, id: string): Promise<{ status: number; error?: string } | null> {
  const db = d.env.DB;
  const ev = await db.prepare("SELECT e.id, e.payload, e.attempts, m.company_id, m.app, m.env FROM meet_event e JOIN meet_meeting m ON m.id = e.meeting_id WHERE e.id = ? AND e.delivered = 0").bind(id).first<any>();
  if (!ev) return null;
  let r: { status: number; error?: string; unwanted?: boolean };
  try {
    r = await d.company(ev.company_id).meetDeliver(ev.app, ev.env === "preview" ? "preview" : "production", ev.payload, ev.id);
  } catch (e) {
    r = { status: 0, error: String((e as Error)?.message || e).slice(0, 200) };
  }
  const attempts = Number(ev.attempts) + 1;
  const ok = r.status >= 200 && r.status < 300;
  const done = ok || r.unwanted || attempts >= MEET_DELIVERY_TRIES;
  await db
    .prepare("UPDATE meet_event SET delivered = ?, attempts = ?, next_at = ?, payload = CASE WHEN ? THEN NULL ELSE payload END, last_error = ? WHERE id = ?")
    .bind(ok ? 1 : done ? 2 : 0, attempts, done ? null : new Date((d.now || Date.now)() + backoffMs(attempts)).toISOString(), done ? 1 : 0, ok ? null : String(r.error || `status ${r.status}`).slice(0, 300), id)
    .run();
  return r;
}

// ---------- Files ----------

function companyFiles(d: MeetEventDeps, companyId: string, tier: string): ScopedFiles | null {
  if (!d.env.FILES) return null;
  return new ScopedFiles({ bucket: d.env.FILES, db: d.env.DB, companies: d.env.COMPANY_DO, companyId, tier: tier === "paid" ? "paid" : "free", scope: { kind: "company" } });
}

const CONTENT_TYPES: Record<string, string> = { mp4: "video/mp4", webm: "audio/webm", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", wav: "audio/wav", csv: "text/csv", json: "application/json", txt: "text/plain", md: "text/markdown", vtt: "text/vtt", srt: "text/plain", tar: "application/x-tar" };

const FILE_TRIES = 8;

/** How a queued file ends (stored, or skipped with the reason), and how it
 *  is tried again later (FILE_TRIES times). */
function fileSteps(d: MeetEventDeps, f: any) {
  const db = d.env.DB;
  const now = (d.now || Date.now)();
  const finish = (status: string, note: string | null, size: number | null = null) =>
    db
      .prepare("UPDATE meet_file SET status = ?, note = ?, size = COALESCE(?, size), source_url = CASE WHEN ? IN ('stored', 'skipped') THEN NULL ELSE source_url END, expires_at = ?, next_at = NULL WHERE key = ?")
      .bind(status, note, size, status, status === "stored" && (f.kind === "video" || f.kind === "audio") ? new Date(now + MEET_LIMITS.fileRetentionDays * 86400_000).toISOString() : null, f.key)
      .run();
  const retry = async (note: string) => {
    const attempts = Number(f.attempts) + 1;
    if (attempts >= FILE_TRIES) return finish("skipped", note);
    await db.prepare("UPDATE meet_file SET attempts = ?, next_at = ?, note = ? WHERE key = ?").bind(attempts, new Date(now + backoffMs(attempts)).toISOString(), note, f.key).run();
  };
  return { finish, retry };
}

/** RealtimeKit's signed links only: https on a public host. */
function downloadUrl(raw: unknown): URL | null {
  try {
    const u = new URL(String(raw || ""));
    return u.protocol === "https:" && !hostBlockReason(u.hostname) ? u : null;
  } catch {
    return null;
  }
}
const GONE = [403, 404, 410];
const GONE_NOTE = "RealtimeKit no longer has it (its links last 7 days).";

/** A download that sends no bytes this long is given up (tried again later) */
const DOWNLOAD_IDLE_MS = 60_000;
/** From the webhook's waitUntil only files up to this: a larger one is
 *  the cron's (a waitUntil may not outlive a long stream) */
const WEBHOOK_COPY_MAX = 100 * 1024 * 1024;

/** Copy one queued file into the company's files. */
async function copyOne(d: MeetEventDeps, f: any, o: { smallOnly?: boolean } = {}): Promise<unknown> {
  const db = d.env.DB;
  const { finish, retry } = fileSteps(d, f);
  const meeting = await db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(f.meeting_id).first<MeetingRow>();
  if (!meeting) return finish("skipped", "The meeting is gone.");
  const files = companyFiles(d, meeting.company_id, meeting.tier);
  if (!files) return retry("Files aren't available right now.");
  const u = downloadUrl(f.source_url);
  if (!u) return finish("skipped", "Not a download address we fetch.");
  let res: Response;
  // Given up when nothing comes for idleMs: before the answer starts, and
  // between the body's chunks (up to 5 GB takes its time, but never stalls)
  const idle = d.idleMs ?? DOWNLOAD_IDLE_MS;
  const ac = new AbortController();
  let stalled: ((e: Error) => void) | null = null;
  let timer = setTimeout(() => ac.abort(), idle);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      ac.abort();
      stalled?.(new Error("the download stalled"));
    }, idle);
  };
  try {
    res = await (d.fetcher || fetch)(u.toString(), { signal: ac.signal });
  } catch {
    clearTimeout(timer);
    return retry("The download didn't start. Trying again later.");
  }
  if (GONE.includes(res.status) || !res.ok || !res.body) {
    clearTimeout(timer);
    res.body?.cancel().catch(() => {});
    return GONE.includes(res.status) ? finish("skipped", GONE_NOTE) : retry(`RealtimeKit answered ${res.status}. Trying again later.`);
  }
  if (o.smallOnly && !(Number(res.headers.get("content-length")) <= WEBHOOK_COPY_MAX)) {
    // (the cron's: left pending, no try counted)
    clearTimeout(timer);
    res.body.cancel().catch(() => {});
    return;
  }
  bump();
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        stalled = (e) => c.error(e);
      },
      transform(chunk, c) {
        bump();
        c.enqueue(chunk);
      },
      flush() {
        clearTimeout(timer);
      }
    })
  );
  const ext = (/\.([a-z0-9]+)$/i.exec(f.name)?.[1] || "").toLowerCase();
  const contentType = CONTENT_TYPES[ext] || "application/octet-stream";
  const size = Number(res.headers.get("content-length"));
  const path = `meetings/${meeting.id}/${f.name}`;
  try {
    if (Number.isFinite(size) && size > 0) {
      // (a company with a card: up to R2's single upload, files.ts)
      const max = maxFileBytes(meeting.tier === "paid" ? "paid" : "free");
      if (size > max) {
        body.cancel().catch(() => {});
        return finish("skipped", `Larger than ${sizeLabel(max)}: not kept (RealtimeKit keeps it 7 days).`, size);
      }
      await files.put(path, body, { size, contentType });
      await finish("stored", null, size);
    } else {
      // No length: small files only
      const bytes = await readCapped(new Response(body, { headers: res.headers }), MAX_TEXT_BYTES);
      await files.put(path, bytes, { contentType });
      await finish("stored", null, bytes.byteLength);
    }
  } catch (e) {
    if (e instanceof FilesError && (e.status === 507 || e.status === 413)) return finish("skipped", e.message.slice(0, 300));
    return retry(e instanceof FilesError ? e.message.slice(0, 300) : "Storing it failed. Trying again later.");
  } finally {
    clearTimeout(timer);
  }
}

/** Copy the files waiting (of one meeting, or the oldest due). */
export async function copyPendingFiles(d: MeetEventDeps, o: { meetingId?: string; max?: number; smallOnly?: boolean } = {}): Promise<number> {
  const now = new Date((d.now || Date.now)()).toISOString();
  const q = o.meetingId
    ? d.env.DB.prepare("SELECT * FROM meet_file WHERE status = 'pending' AND kind IN ('video', 'audio') AND meeting_id = ? AND (next_at IS NULL OR next_at <= ?) ORDER BY created_at LIMIT ?").bind(o.meetingId, now, o.max ?? 10)
    : d.env.DB.prepare("SELECT * FROM meet_file WHERE status = 'pending' AND kind IN ('video', 'audio') AND (next_at IS NULL OR next_at <= ?) ORDER BY created_at LIMIT ?").bind(now, o.max ?? 20);
  const { results } = await q.all<any>();
  let n = 0;
  for (const f of results || []) {
    try {
      await copyOne(d, f, { smallOnly: o.smallOnly });
      n++;
    } catch (e) {
      console.error("meet: copy failed", String(e).slice(0, 200));
    }
  }
  return n;
}

// ---------- Transcripts and summaries (the cron) ----------

/** Write out the recordings waiting, then make the summaries of calls that
 *  are over. Each is claimed first, so two runs never do the same one. */
export async function writeTranscripts(d: MeetEventDeps): Promise<void> {
  const until = (d.now || Date.now)() + AI_RUN_MS;
  for (const kind of ["transcript", "summary"] as const) {
    const { results } = await d.env.DB
      // (a company in the trash: not written out, unless it comes back)
      .prepare(`SELECT * FROM meet_file WHERE status = 'pending' AND kind = ? AND (next_at IS NULL OR next_at <= ?) AND company_id NOT IN (SELECT company_id FROM company_trash) ORDER BY created_at LIMIT 30`)
      .bind(kind, new Date((d.now || Date.now)()).toISOString())
      .all<any>();
    const waiting = [...(results || [])];
    const worker = async () => {
      for (let f = waiting.shift(); f; f = waiting.shift()) {
        const now = (d.now || Date.now)();
        if (now > until) return;
        try {
          if (kind === "summary" && !(await callOver(d, f.meeting_id, String(f.session_id || ""), Date.parse(f.created_at)))) continue;
          const mine = await d.env.DB
            .prepare("UPDATE meet_file SET next_at = ?, attempts = attempts + 1 WHERE key = ? AND status = 'pending' AND (next_at IS NULL OR next_at <= ?) RETURNING key")
            .bind(new Date(now + CLAIM_MS).toISOString(), f.key, new Date(now).toISOString())
            .first();
          // Counted when claimed: a run that is cut off counts too, since each costs an AI run
          if (mine && Number(f.attempts) >= FILE_TRIES) await fileSteps(d, f).finish("skipped", "Writing it out failed each time.");
          else if (mine) await (kind === "transcript" ? transcribeOne(d, f) : summarizeOne(d, f));
        } catch (e) {
          console.error(`meet: ${kind} failed`, String(e).slice(0, 200));
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  }
}

/** Whether a call ended and all its recordings are written out. */
async function callOver(d: MeetEventDeps, meetingId: string, sessionId: string, queuedAt: number): Promise<boolean> {
  const db = d.env.DB;
  const now = (d.now || Date.now)();
  if (now - queuedAt > STALE_RECORDING_MS) return true;
  const s = await db.prepare("SELECT ended_at FROM meet_session WHERE session_id = ?").bind(sessionId).first<{ ended_at: string | null }>();
  if (!s?.ended_at) return false;
  const open = await db
    .prepare(
      `SELECT 1 AS x FROM meet_recording WHERE session_id = ?1 AND transcribe = 1 AND status NOT IN ('UPLOADED', 'ERRORED') AND created_at > ?2
       UNION ALL SELECT 1 FROM meet_file WHERE meeting_id = ?3 AND session_id = ?1 AND kind = 'transcript' AND status = 'pending' LIMIT 1`
    )
    .bind(sessionId, new Date(now - STALE_RECORDING_MS).toISOString(), meetingId)
    .first();
  return !open;
}

/** What was recorded, as a transcript in the company's files. */
async function transcribeOne(d: MeetEventDeps, f: any): Promise<unknown> {
  const db = d.env.DB;
  const { finish, retry } = fileSteps(d, f);
  const meeting = await db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(f.meeting_id).first<MeetingRow>();
  if (!meeting) return finish("skipped", "The meeting is gone.");
  const rec = await db
    .prepare("SELECT recording_id, session_id, started_at, stopped_at, off_at, seconds, summarize FROM meet_recording WHERE meeting_id = ? AND ? = 'transcript-' || recording_id || '.csv'")
    .bind(meeting.id, String(f.name).split("/").pop())
    .first<RecordingRow>();
  if (!rec) return finish("skipped", "Its recording is gone.");
  // Written out by a model: not in an EU company whose owner blocks that (outside-eu.ts)
  const outside = await outsideEuRefusalStrict(db, meeting.company_id, "ai").catch(() => undefined);
  if (outside === undefined) return retry("The company's settings couldn't be read. Trying again later.");
  if (outside) return finish("skipped", outside);
  const files = companyFiles(d, meeting.company_id, meeting.tier);
  const u = downloadUrl(f.source_url);
  if (!u) return finish("skipped", "Not a download address we fetch.");
  if (!files) return retry("Files aren't available right now.");
  let gone = false;
  const open = async () => {
    const res = await (d.fetcher || fetch)(u.toString(), { signal: AbortSignal.timeout(10 * 60_000) });
    if (GONE.includes(res.status)) gone = true;
    if (!res.ok || !res.body) throw new TranscribeError(`RealtimeKit answered ${res.status}.`);
    return res.body;
  };
  const ext = (/\.([a-z0-9]+)$/i.exec(u.pathname)?.[1] || "").toLowerCase();
  let lines: SpokenLine[];
  let model: string;
  try {
    ({ lines, model } = await transcribeAudio(d.env.AI as unknown as MeetAi, open, { contentType: CONTENT_TYPES[ext] || "audio/mpeg", mp3: ext === "mp3", language: aiConfig(meeting).transcription?.language }));
  } catch (e) {
    if (gone) return finish("skipped", GONE_NOTE);
    console.error("meet: transcription failed", String((e as Error)?.message || e).slice(0, 200));
    return retry("Writing out the recording failed. Trying again later.");
  }
  // Transcription was switched off while it recorded: nothing that was said after
  if (rec.off_at && rec.started_at) lines = lines.filter((l) => Number(rec.started_at) + l.ms < Number(rec.off_at));
  // Metered before it is stored: a retry of what follows meters nothing twice
  await meterTranscript(d, meeting, rec, model);
  if (!lines.length) return finish("skipped", "Nothing was said in the recording.");
  const bytes = new TextEncoder().encode(transcriptCsv(lines, Number(rec.started_at) || Date.parse(f.created_at)));
  try {
    await files.put(`meetings/${meeting.id}/${f.name}`, bytes, { contentType: CONTENT_TYPES.csv });
  } catch (e) {
    if (e instanceof FilesError && (e.status === 507 || e.status === 413)) return finish("skipped", e.message.slice(0, 300));
    return retry("Storing it failed. Trying again later.");
  }
  // The summary first (it waits for this one): a failure here is tried again
  const sessionId = String(f.session_id || "");
  if (rec.summarize) await queueSummary(db, meeting, sessionId, new Date((d.now || Date.now)()).toISOString());
  await finish("stored", null, bytes.byteLength);
  await writeNotes(d, meeting, sessionId).catch((e) => console.error("meet: notes failed", String(e).slice(0, 200)));
  await tellApp(d, meeting, "meeting.transcript", sessionId, f.name);
}

/** The summary of everything recorded in a session. */
async function summarizeOne(d: MeetEventDeps, f: any): Promise<unknown> {
  const db = d.env.DB;
  const { finish, retry } = fileSteps(d, f);
  const meeting = await db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(f.meeting_id).first<MeetingRow>();
  if (!meeting) return finish("skipped", "The meeting is gone.");
  const sessionId = String(f.session_id || "");
  const outside = await outsideEuRefusalStrict(db, meeting.company_id, "ai").catch(() => undefined);
  if (outside === undefined) return retry("The company's settings couldn't be read. Trying again later.");
  if (outside) return finish("skipped", outside);
  const files = companyFiles(d, meeting.company_id, meeting.tier);
  if (!files) return retry("Files aren't available right now.");
  const transcript = await sessionTranscript(d, meeting, sessionId);
  if (!transcript) return finish("skipped", "There is no transcript to summarize.");
  const guest = followUpOf(meeting);
  const company = (await db.prepare("SELECT name FROM company WHERE id = ?").bind(meeting.company_id).first<{ name: string | null }>())?.name || "";
  const names = [company, guest?.name || "", ...(await peopleIn(d, sessionId)), ...(aiConfig(meeting).transcription?.keywords || [])].filter(Boolean);
  let spoken = transcript.replace(/\*\*/g, "");
  let bytes: Uint8Array;
  try {
    spoken = await fixNames(d.env.AI as unknown as MeetAi, spoken, names);
    bytes = new TextEncoder().encode(await summarize(d.env.AI as unknown as MeetAi, spoken, aiConfig(meeting).summarization, names));
    await files.put(`meetings/${meeting.id}/${f.name}`, bytes, { contentType: CONTENT_TYPES.md });
  } catch (e) {
    if (e instanceof FilesError && (e.status === 507 || e.status === 413)) return finish("skipped", e.message.slice(0, 300));
    console.error("meet: summary failed", String((e as Error)?.message || e).slice(0, 200));
    return retry("Making the summary failed. Trying again later.");
  }
  // The email to the guest, once; when this fails the draft only says thank you
  let followUpText: string | undefined;
  if (guest && meeting.notes && !(await db.prepare("SELECT 1 AS x FROM meet_session WHERE session_id = ? AND follow_up_done = 1").bind(sessionId).first())) {
    const write = () => writeFollowUp(d.env.AI as unknown as MeetAi, spoken, { company, guest: guest.name }, names);
    followUpText = await write()
      .catch(write)
      .catch((e) => {
        console.error("meet: follow-up failed", String((e as Error)?.message || e).slice(0, 200));
        return undefined;
      });
  }
  await finish("stored", null, bytes.byteLength);
  await writeNotes(d, meeting, sessionId, followUpText).catch((e) => console.error("meet: notes failed", String(e).slice(0, 200)));
  await tellApp(d, meeting, "meeting.summary", sessionId, f.name);
}

/** The app's ai_config of a meeting (checked when it came, meet.ts). */
function aiConfig(m: MeetingRow): { transcription?: { language?: string; keywords?: string[] }; summarization?: SummaryOptions } {
  try {
    return JSON.parse(m.ai_config || "{}") || {};
  } catch {
    return {};
  }
}

/** Who gets the follow-up draft (checked when it came, meet.ts). */
function followUpOf(m: MeetingRow): { email: string; name?: string } | null {
  try {
    return m.follow_up ? JSON.parse(m.follow_up) : null;
  } catch {
    return null;
  }
}

/** An event of ours to the app: the file is stored (env.MEET.file). */
async function tellApp(d: MeetEventDeps, meeting: MeetingRow, event: string, sessionId: string, file: string) {
  const id = crypto.randomUUID();
  await d.env.DB
    .prepare("INSERT INTO meet_event (id, company_id, meeting_id, type, payload, processed, delivered, attempts, received_at) VALUES (?, ?, ?, ?, ?, 1, 0, 0, ?)")
    .bind(id, meeting.company_id, meeting.id, event, JSON.stringify({ event, meeting: { id: meeting.id, sessionId, title: meeting.title }, file }), new Date((d.now || Date.now)()).toISOString())
    .run();
  await deliverEvent(d, id).catch((e) => console.error("meet: delivery failed", String(e).slice(0, 200)));
}

/** RealtimeKit's own transcription, still on at a meeting from before we did
 *  this ourselves: switched off there (our own flag stays). */
async function switchOffAtRtk(d: MeetEventDeps): Promise<void> {
  if (!d.rtk) return;
  const { results } = await d.env.DB.prepare("SELECT id FROM meet_meeting WHERE rtk_off = 0 AND (transcribe = 1 OR summarize = 1) ORDER BY created_at DESC LIMIT 25").all<{ id: string }>();
  for (const r of results || []) {
    const a = await d.rtk("PATCH", `/meetings/${r.id}`, { transcribe_on_end: false, summarize_on_end: false });
    if (a.status === 404 || (a.status >= 200 && a.status < 300)) await d.env.DB.prepare("UPDATE meet_meeting SET rtk_off = 1 WHERE id = ?").bind(r.id).run();
    else break;
  }
}

/** Live captions off at RealtimeKit in the EU companies whose owner blocks AI
 *  outside the EU (outside-eu.ts): their own presets that have them, so who was
 *  added before joins without. One company, right after its block; or every one
 *  (the cron), for what failed then. They stay off once the block is lifted:
 *  the app turns them on again (updatePreset). A call running at that moment
 *  may keep them until it ends. */
export async function switchOffCaptions(db: D1Database, rtk: RtkCall | null, companyId?: string): Promise<void> {
  if (!rtk) return;
  const { results } = await db
    .prepare(`SELECT p.preset_id AS id FROM meet_preset p JOIN "company" c ON c.id = p.company_id WHERE p.captions = 1 AND c.region = 'eu' AND (c.outside_eu_blocked_at IS NOT NULL OR (c.outside_eu_waits_at IS NOT NULL AND c.outside_eu_at IS NULL)) AND (?1 IS NULL OR c.id = ?1) LIMIT 100`)
    .bind(companyId ?? null)
    .all<{ id: string }>();
  for (const p of results || []) {
    const a = await rtk("PATCH", `/presets/${p.id}`, { permissions: { transcription_enabled: false } });
    if (a.status === 404 || (a.status >= 200 && a.status < 300)) await db.prepare("UPDATE meet_preset SET captions = 0 WHERE preset_id = ?").bind(p.id).run();
    else console.error("meet: captions not switched off", a.status);
  }
}

/** Everything written out of a session, in the order it was recorded. */
async function sessionTranscript(d: MeetEventDeps, meeting: MeetingRow, sessionId: string): Promise<string | null> {
  const { results } = await d.env.DB.prepare("SELECT name FROM meet_file WHERE meeting_id = ? AND session_id = ? AND kind = 'transcript' AND status = 'stored'").bind(meeting.id, sessionId).all<{ name: string }>();
  const csvs: { at: number; csv: string }[] = [];
  for (const r of results || []) {
    const csv = await readText(d, meeting, r.name);
    if (csv) csvs.push({ at: Number(/^"(\d+)"/.exec(csv)?.[1]) || 0, csv });
  }
  if (!csvs.length) return null;
  const s = await d.env.DB.prepare("SELECT started_at FROM meet_session WHERE session_id = ?").bind(sessionId).first<{ started_at: string | null }>();
  return transcriptLines(csvs.sort((a, b) => a.at - b.at).map((c) => c.csv).join("\n"), Date.parse(s?.started_at || "") || undefined).join("\n\n") || null;
}

/** Names of the people in a session, as they typed them (RealtimeKit's
 *  record of it); none when it doesn't say. */
async function peopleIn(d: MeetEventDeps, sessionId: string): Promise<string[]> {
  try {
    const a = d.rtk ? await d.rtk("GET", `/sessions/${sessionId}/participants`, undefined, { per_page: "100" }) : null;
    const list = a && a.status === 200 ? a.json?.data?.participants : null;
    return [...new Set((Array.isArray(list) ? list : []).map((p: any) => String(p?.display_name || "").replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 20) as string[];
  } catch {
    return [];
  }
}

/** Read a stored text file of a meeting (transcript, summary). */
async function readText(d: MeetEventDeps, meeting: MeetingRow, name: string): Promise<string | null> {
  const files = companyFiles(d, meeting.company_id, meeting.tier);
  if (!files) return null;
  try {
    const f = await files.get(`meetings/${meeting.id}/${name}`);
    if (!f) return null;
    return new TextDecoder().decode(await readCapped(new Response(f.body), MAX_TEXT_BYTES));
  } catch {
    return null;
  }
}

/** RealtimeKit's transcript CSV ("start ms","peer","user","custom","name","text") as lines. */
export function transcriptLines(csv: string, sessionStartMs?: number): string[] {
  const out: string[] = [];
  // RealtimeKit writes the start as a time (epoch ms), the docs as an
  // offset: either way, minutes and seconds from the call's start
  let base: number | null = null;
  for (const line of csv.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells: string[] = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') (cur += '"'), i++;
        else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") cells.push(cur), (cur = "");
      else cur += ch;
    }
    cells.push(cur);
    if (cells.length < 6) continue;
    const raw = Number(cells[0]);
    if (base === null && Number.isFinite(raw)) base = raw > 1e11 ? (sessionStartMs && sessionStartMs <= raw ? sessionStartMs : raw) : 0;
    const ms = Number.isFinite(raw) ? Math.max(0, raw - (base || 0)) : NaN;
    const t = Number.isFinite(ms) ? `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}` : "";
    const text = cells.slice(5).join(",").replace(/\s+/g, " ").trim();
    if (text) out.push(`**${cells[4].replace(/[*_`\[\]]/g, "").slice(0, 60) || "Someone"}**${t ? ` (${t})` : ""}: ${text}`);
  }
  return out;
}

/** The notes document of a session, once a transcript is in (again with the
 *  next one, and with the summary). */
async function writeNotes(d: MeetEventDeps, meeting: MeetingRow, sessionId: string, followUpText?: string): Promise<void> {
  if (!meeting.notes || !sessionId) return;
  const db = d.env.DB;
  const s = await db.prepare("SELECT * FROM meet_session WHERE session_id = ? AND meeting_id = ?").bind(sessionId, meeting.id).first<any>();
  const stored = await db.prepare("SELECT name, kind, status FROM meet_file WHERE meeting_id = ? AND session_id = ?").bind(meeting.id, sessionId).all<any>();
  const rows = stored.results || [];
  const summaryRow = rows.find((r) => r.kind === "summary" && r.status === "stored");
  const transcript = await sessionTranscript(d, meeting, sessionId);
  if (!transcript && !summaryRow) return;
  const summary = summaryRow ? await readText(d, meeting, summaryRow.name) : null;
  const people = await db.prepare("SELECT custom_id, joined_at, left_at FROM meet_presence WHERE meeting_id = ? AND session_id = ?").bind(meeting.id, sessionId).all<any>();
  const ms = (people.results || []).reduce((a, r) => a + Math.max(0, (Number(r.left_at) || Number(r.joined_at)) - Number(r.joined_at)), 0);
  const followUp = followUpOf(meeting);
  const out = await d.company(meeting.company_id).meetNotes({
    meetingId: meeting.id,
    sessionId,
    env: meeting.env,
    title: meeting.title || "Call",
    doc: s?.notes_doc || null,
    startedAt: s?.started_at || null,
    minutes: Math.round(ms / 60_000),
    people: await peopleIn(d, sessionId),
    transcript,
    summary,
    // The follow-up draft comes with the summary, once
    followUp: followUp && summary && !s?.follow_up_done ? { ...followUp, ...(followUpText === undefined ? {} : { text: followUpText }) } : null,
    files: rows.filter((r) => r.status === "stored").map((r) => `meetings/${meeting.id}/${r.name}`)
  });
  if (out?.title) {
    await db
      .prepare(
        "INSERT INTO meet_session (session_id, meeting_id, company_id, notes_doc, follow_up_done) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET notes_doc = excluded.notes_doc, follow_up_done = MAX(follow_up_done, excluded.follow_up_done)"
      )
      .bind(sessionId, meeting.id, meeting.company_id, out.title, summary ? 1 : 0)
      .run();
  }
}

// ---------- The cron (every 15 minutes) ----------

/** Deliveries to retry, files to copy or delete, calls over the day's
 *  minutes, presences whose leave never came. */
export async function meetCron(d: MeetEventDeps): Promise<void> {
  const db = d.env.DB;
  const now = (d.now || Date.now)();
  const iso = new Date(now).toISOString();
  try {
    const { results } = await db.prepare("SELECT id FROM meet_event WHERE delivered = 0 AND processed = 1 AND (next_at IS NULL OR next_at <= ?) ORDER BY received_at LIMIT 50").bind(iso).all<{ id: string }>();
    for (const r of results || []) await deliverEvent(d, r.id).catch((e) => console.error("meet: retry failed", String(e).slice(0, 200)));
  } catch (e) {
    console.error("meet cron: deliveries", String(e).slice(0, 200));
  }
  await copyPendingFiles(d, { max: 20 }).catch((e) => console.error("meet cron: files", String(e).slice(0, 200)));
  await switchOffAtRtk(d).catch((e) => console.error("meet cron: transcription at RealtimeKit", String(e).slice(0, 200)));
  await switchOffCaptions(db, d.rtk).catch((e) => console.error("meet cron: captions", String(e).slice(0, 200)));
  await deleteExpiredFiles(d).catch((e) => console.error("meet cron: expiry", String(e).slice(0, 200)));
  try {
    // Lost leaves: closed without minutes (logged), so nobody stays "in a
    // call" for ever
    // (billed up to now: the call minutes are Cloudflare's to us all the same)
    const stale = await db.prepare("SELECT peer_id, meeting_id FROM meet_presence WHERE left_at IS NULL AND joined_at < ? LIMIT 200").bind(now - STALE_PRESENCE_MS).all<{ peer_id: string; meeting_id: string }>();
    for (const r of stale.results || []) {
      const row = await db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(r.meeting_id).first<MeetingRow>();
      if (row) await closePresence(d, row, r.peer_id, now).catch((e) => console.error("meet: stale close failed", String(e).slice(0, 200)));
      else await db.prepare("UPDATE meet_presence SET left_at = joined_at WHERE peer_id = ?").bind(r.peer_id).run();
    }
    if ((stale.results || []).length) console.log(JSON.stringify({ meet_stale_presences: stale.results!.length }));
    const { results } = await db.prepare("SELECT DISTINCT company_id FROM meet_presence WHERE left_at IS NULL LIMIT 200").all<{ company_id: string }>();
    for (const r of results || []) await enforceDailyMinutes(d, r.company_id);
  } catch (e) {
    console.error("meet cron: minutes", String(e).slice(0, 200));
  }
  // Last: it can take minutes
  await writeTranscripts(d).catch((e) => console.error("meet cron: transcripts", String(e).slice(0, 200)));
  // Old events (delivered or given up) after 30 days
  await db.prepare("DELETE FROM meet_event WHERE delivered != 0 AND received_at < ?").bind(new Date(now - 30 * 86400_000).toISOString()).run().catch(() => {});
}

/** Audio and video past their days. */
export async function deleteExpiredFiles(d: MeetEventDeps): Promise<number> {
  const db = d.env.DB;
  const iso = new Date((d.now || Date.now)()).toISOString();
  const { results } = await db.prepare("SELECT f.key, f.meeting_id, f.name, f.company_id, m.tier FROM meet_file f LEFT JOIN meet_meeting m ON m.id = f.meeting_id WHERE f.status = 'stored' AND f.expires_at IS NOT NULL AND f.expires_at <= ? LIMIT 100").bind(iso).all<any>();
  let n = 0;
  for (const f of results || []) {
    const files = companyFiles(d, f.company_id, f.tier || "paid");
    if (!files) break;
    try {
      await files.delete(`meetings/${f.meeting_id}/${f.name}`);
      await db.prepare("UPDATE meet_file SET status = 'deleted', note = ? WHERE key = ?").bind(`Deleted after ${MEET_LIMITS.fileRetentionDays} days.`, f.key).run();
      n++;
    } catch (e) {
      console.error("meet: expiry delete failed", String(e).slice(0, 200));
    }
  }
  return n;
}

// ---------- A deleted company ----------

/** Its calls end, its own presets go, and its rows (its files go with the
 *  company's own prefix in R2, files.ts). toTrash: only the calls end. */
export async function forgetMeet(env: Env, companyId: string, toTrash = false): Promise<void> {
  const db = env.DB;
  const rtk = rtkClient(env);
  if (rtk) {
    const live = await db.prepare("SELECT DISTINCT meeting_id FROM meet_presence WHERE company_id = ? AND left_at IS NULL").bind(companyId).all<{ meeting_id: string }>().catch(() => ({ results: [] as { meeting_id: string }[] }));
    for (const r of live.results || []) await rtk("POST", `/meetings/${r.meeting_id}/active-session/kick-all`, {}).catch(() => null);
    // Meetings someone could still join (tokens last a day) are closed;
    // older ones have no valid token left. A handful of calls, not one per
    // meeting ever made: RealtimeKit's API limit is every company's
    const since = new Date(Date.now() - (MEET_LIMITS.tokenHours + 1) * 3600_000).toISOString();
    const meetings = await db
      .prepare("SELECT DISTINCT meeting_id AS id FROM meet_participant WHERE company_id = ? AND created_at > ? LIMIT 300")
      .bind(companyId, since)
      .all<{ id: string }>()
      .catch(() => ({ results: [] as { id: string }[] }));
    for (const r of meetings.results || []) await rtk("PATCH", `/meetings/${r.id}`, { status: "INACTIVE" }).catch(() => null);
    if (toTrash) return;
    const presets = await db.prepare("SELECT preset_id FROM meet_preset WHERE company_id = ?").bind(companyId).all<{ preset_id: string }>().catch(() => ({ results: [] as { preset_id: string }[] }));
    for (const r of presets.results || []) await rtk("DELETE", `/presets/${r.preset_id}`).catch(() => null);
  }
  if (toTrash) return;
  for (const t of ["meet_event", "meet_file", "meet_presence", "meet_session", "meet_recording", "meet_participant", "meet_preset", "meet_meeting"]) {
    await db.prepare(`DELETE FROM ${t} WHERE company_id = ?`).bind(companyId).run().catch((e) => console.log(`meet forget ${t} failed`, String(e).slice(0, 120)));
  }
}
