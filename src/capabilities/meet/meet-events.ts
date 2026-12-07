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
//    minutes when someone leaves (usage meet_minutes, and transcription or
//    live captions where they were on), a recording's minutes when it is
//    uploaded (meet_recording_minutes), the day's minutes (D1 daily_cap
//    meet_min:<company>; over MEET_LIMITS.dailyMinutes, every call of the
//    company is ended), people over a meeting's limit removed at once.
// 4. Files: recordings, transcripts and summaries are copied into the
//    company's files (R2, meetings/<meeting id>/...; meet_file), by the
//    cron when not at once. Audio and video are deleted after
//    MEET_LIMITS.fileRetentionDays; transcripts and summaries stay.
// 5. Notes: a meeting with notes gets a company document (the company DO's
//    meetNotes) once its transcript (and summary, when one comes) is in.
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
import { hostBlockReason, readCapped } from "../../platform/net-guard";
import { ScopedFiles, FilesError, MAX_FILE_BYTES } from "../files/files";
import { MEET_LIMITS, minutesToday, liveInMeeting, rtkClient, type MeetingRow, type RtkCall } from "./meet";

export const MEET_WEBHOOK_PATH = "/webhooks/realtimekit";
export const MEET_PUBLIC_KEY_URL = "https://api.realtime.cloudflare.com/.well-known/webhooks.json";
/** The events the platform's registration asks for */
export const MEET_EVENTS = [
  "meeting.started",
  "meeting.ended",
  "meeting.participantJoined",
  "meeting.participantLeft",
  "meeting.chatSynced",
  "recording.statusUpdate",
  "meeting.transcript",
  "meeting.summary"
] as const;
/** Tries to hand one event to the app (the first, then the cron's) */
export const MEET_DELIVERY_TRIES = 6;
const MAX_BODY = 256 * 1024;
/** A presence with no leave after this long is closed (a lost webhook) */
const STALE_PRESENCE_MS = 36 * 3600_000;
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
  followUp: { email: string; name?: string } | null;
  files: string[];
}

export interface MeetEventDeps {
  env: Env;
  rtk: RtkCall | null;
  company: (companyId: string) => MeetCompanyStub;
  waitUntil: (p: Promise<unknown>) => void;
  now?: () => number;
  fetcher?: typeof fetch;
}

export function meetEventDeps(env: Env, waitUntil: (p: Promise<unknown>) => void): MeetEventDeps {
  return {
    env,
    rtk: rtkClient(env),
    company: (id) => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as MeetCompanyStub,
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

/** Post-meeting transcription works on each person's audio of the whole
 *  session: metered once per session, when its transcript comes, by the
 *  minutes of everyone in it. */
async function meterTranscript(d: MeetEventDeps, row: MeetingRow, sessionId: string) {
  if (!sessionId) return;
  const db = d.env.DB;
  const s = await db.prepare("SELECT transcript_metered FROM meet_session WHERE session_id = ?").bind(sessionId).first<{ transcript_metered: number }>();
  if (s?.transcript_metered) return;
  const { results } = await db.prepare("SELECT joined_at, left_at FROM meet_presence WHERE meeting_id = ? AND session_id = ?").bind(row.id, sessionId).all<{ joined_at: number; left_at: number | null }>();
  const now = (d.now || Date.now)();
  const minutes = (results || []).reduce((a, r) => a + minutesOf(Math.max(0, (Number(r.left_at) || now) - Number(r.joined_at))), 0);
  await meter(d, row, { meet_transcript_minutes: minutes }, `transcript:${sessionId}`);
  await db.prepare("UPDATE meet_session SET transcript_metered = 1 WHERE session_id = ?").bind(sessionId).run();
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
  const full = sessionId ? `${sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60)}/${name}` : name;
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
  await db.prepare("INSERT OR IGNORE INTO meet_recording (recording_id, meeting_id, company_id, metered, created_at) VALUES (?, ?, ?, 0, ?)").bind(id, row.id, row.company_id, new Date().toISOString()).run();
  if (r.status !== "UPLOADED") return;
  const known = await db.prepare("SELECT metered FROM meet_recording WHERE recording_id = ?").bind(id).first<{ metered: number }>();
  if (!known?.metered) {
    // Metered first (the report id makes a retry safe), then marked
    const seconds = Number(r.recordingDuration) || (Date.parse(r.stoppedTime) - Date.parse(r.startedTime)) / 1000 || 0;
    if (seconds > 0) await meter(d, row, { meet_recording_minutes: minutesOf(seconds * 1000) }, `rec:${id}`);
    await db.prepare("UPDATE meet_recording SET metered = 1 WHERE recording_id = ?").bind(id).run();
  }
  const session = eventSessionId(p);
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
  else if (type === "meeting.transcript") {
    await meterTranscript(d, row, eventSessionId(p));
    if (typeof p.transcriptDownloadUrl === "string") await queueFile(d, row, eventSessionId(p), "transcript.csv", "transcript", p.transcriptDownloadUrl);
  }
  else if (type === "meeting.summary" && typeof p.summaryDownloadUrl === "string") await queueFile(d, row, eventSessionId(p), "summary.md", "summary", p.summaryDownloadUrl);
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
      await copyPendingFiles(d, { meetingId: row.id, max: 10 }).catch((e) => console.error("meet: file copy failed", String(e).slice(0, 200)));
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
  return new ScopedFiles({ bucket: d.env.FILES, db: d.env.DB, companyId, tier: tier === "paid" ? "paid" : "free", scope: { kind: "company" } });
}

const CONTENT_TYPES: Record<string, string> = { mp4: "video/mp4", webm: "audio/webm", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", wav: "audio/wav", csv: "text/csv", json: "application/json", txt: "text/plain", md: "text/markdown", vtt: "text/vtt", srt: "text/plain", tar: "application/x-tar" };

/** Copy one queued file into the company's files. */
async function copyOne(d: MeetEventDeps, f: any): Promise<unknown> {
  const db = d.env.DB;
  const now = (d.now || Date.now)();
  const finish = (status: string, note: string | null, size: number | null = null) =>
    db
      .prepare("UPDATE meet_file SET status = ?, note = ?, size = COALESCE(?, size), source_url = CASE WHEN ? IN ('stored', 'skipped') THEN NULL ELSE source_url END, expires_at = ?, next_at = NULL WHERE key = ?")
      .bind(status, note, size, status, status === "stored" && (f.kind === "video" || f.kind === "audio") ? new Date(now + MEET_LIMITS.fileRetentionDays * 86400_000).toISOString() : null, f.key)
      .run();
  const retry = async (note: string) => {
    const attempts = Number(f.attempts) + 1;
    if (attempts >= 8) return finish("skipped", note);
    await db.prepare("UPDATE meet_file SET attempts = ?, next_at = ?, note = ? WHERE key = ?").bind(attempts, new Date(now + backoffMs(attempts)).toISOString(), note, f.key).run();
  };
  const meeting = await db.prepare("SELECT * FROM meet_meeting WHERE id = ?").bind(f.meeting_id).first<MeetingRow>();
  if (!meeting) return finish("skipped", "The meeting is gone.");
  const files = companyFiles(d, meeting.company_id, meeting.tier);
  if (!files) return retry("Files aren't available right now.");
  let u: URL;
  try {
    u = new URL(String(f.source_url || ""));
  } catch {
    return finish("skipped", "No address to download it from.");
  }
  // RealtimeKit's signed links only: https on a public host
  if (u.protocol !== "https:" || hostBlockReason(u.hostname)) return finish("skipped", "Not a download address we fetch.");
  let res: Response;
  try {
    res = await (d.fetcher || fetch)(u.toString(), { signal: AbortSignal.timeout(60_000) });
  } catch {
    return retry("The download didn't start. Trying again later.");
  }
  if (res.status === 403 || res.status === 404 || res.status === 410) return finish("skipped", "RealtimeKit no longer has it (its links last 7 days).");
  if (!res.ok || !res.body) return retry(`RealtimeKit answered ${res.status}. Trying again later.`);
  const ext = (/\.([a-z0-9]+)$/i.exec(f.name)?.[1] || "").toLowerCase();
  const contentType = CONTENT_TYPES[ext] || "application/octet-stream";
  const size = Number(res.headers.get("content-length"));
  const path = `meetings/${meeting.id}/${f.name}`;
  try {
    if (Number.isFinite(size) && size > 0) {
      if (size > MAX_FILE_BYTES) {
        res.body.cancel().catch(() => {});
        return finish("skipped", `Larger than ${MAX_FILE_BYTES / 1024 / 1024} MB: not kept (RealtimeKit keeps it 7 days).`, size);
      }
      await files.put(path, res.body, { size, contentType });
      await finish("stored", null, size);
    } else {
      // No length: small files only (transcripts, summaries)
      const bytes = await readCapped(res, MAX_TEXT_BYTES);
      await files.put(path, bytes, { contentType });
      await finish("stored", null, bytes.byteLength);
    }
  } catch (e) {
    if (e instanceof FilesError && (e.status === 507 || e.status === 413)) return finish("skipped", e.message.slice(0, 300));
    return retry(e instanceof FilesError ? e.message.slice(0, 300) : "Storing it failed. Trying again later.");
  }
  if (f.kind === "transcript" || f.kind === "summary") await writeNotes(d, meeting, String(f.session_id || "")).catch((e) => console.error("meet: notes failed", String(e).slice(0, 200)));
}

/** Copy the files waiting (of one meeting, or the oldest due). */
export async function copyPendingFiles(d: MeetEventDeps, o: { meetingId?: string; max?: number } = {}): Promise<number> {
  const now = new Date((d.now || Date.now)()).toISOString();
  const q = o.meetingId
    ? d.env.DB.prepare("SELECT * FROM meet_file WHERE status = 'pending' AND meeting_id = ? AND (next_at IS NULL OR next_at <= ?) ORDER BY created_at LIMIT ?").bind(o.meetingId, now, o.max ?? 10)
    : d.env.DB.prepare("SELECT * FROM meet_file WHERE status = 'pending' AND (next_at IS NULL OR next_at <= ?) ORDER BY created_at LIMIT ?").bind(now, o.max ?? 20);
  const { results } = await q.all<any>();
  let n = 0;
  for (const f of results || []) {
    try {
      await copyOne(d, f);
      n++;
    } catch (e) {
      console.error("meet: copy failed", String(e).slice(0, 200));
    }
  }
  return n;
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

/** The notes document of a session, once its transcript is in (and its
 *  summary, when the meeting makes one). */
async function writeNotes(d: MeetEventDeps, meeting: MeetingRow, sessionId: string): Promise<void> {
  if (!meeting.notes || !sessionId) return;
  const db = d.env.DB;
  const s = await db.prepare("SELECT * FROM meet_session WHERE session_id = ? AND meeting_id = ?").bind(sessionId, meeting.id).first<any>();
  const prefix = sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
  const stored = await db.prepare("SELECT name, kind, status FROM meet_file WHERE meeting_id = ? AND session_id = ?").bind(meeting.id, sessionId).all<any>();
  const rows = stored.results || [];
  const transcriptRow = rows.find((r) => r.kind === "transcript" && r.status === "stored");
  const summaryRow = rows.find((r) => r.kind === "summary" && r.status === "stored");
  if (!transcriptRow && !summaryRow) return;
  const transcript = transcriptRow ? await readText(d, meeting, `${prefix}/transcript.csv`) : null;
  const summary = summaryRow ? await readText(d, meeting, `${prefix}/summary.md`) : null;
  const people = await db.prepare("SELECT custom_id, joined_at, left_at FROM meet_presence WHERE meeting_id = ? AND session_id = ?").bind(meeting.id, sessionId).all<any>();
  const ms = (people.results || []).reduce((a, r) => a + Math.max(0, (Number(r.left_at) || Number(r.joined_at)) - Number(r.joined_at)), 0);
  const names = transcript ? [...new Set(transcriptLines(transcript).map((l) => /^\*\*(.+?)\*\*/.exec(l)?.[1] || "").filter(Boolean))].slice(0, 20) : [];
  let followUp: { email: string; name?: string } | null = null;
  try {
    followUp = meeting.follow_up ? JSON.parse(meeting.follow_up) : null;
  } catch {}
  const out = await d.company(meeting.company_id).meetNotes({
    meetingId: meeting.id,
    sessionId,
    env: meeting.env,
    title: meeting.title || "Call",
    doc: s?.notes_doc || null,
    startedAt: s?.started_at || null,
    minutes: Math.round(ms / 60_000),
    people: names,
    transcript: transcript ? transcriptLines(transcript, Date.parse(s?.started_at || "") || undefined).join("\n\n") : null,
    summary,
    // The follow-up draft is made from the summary, once
    followUp: summary && !s?.follow_up_done ? followUp : null,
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
 *  company's own prefix in R2, files.ts). */
export async function forgetMeet(env: Env, companyId: string): Promise<void> {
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
    const presets = await db.prepare("SELECT preset_id FROM meet_preset WHERE company_id = ?").bind(companyId).all<{ preset_id: string }>().catch(() => ({ results: [] as { preset_id: string }[] }));
    for (const r of presets.results || []) await rtk("DELETE", `/presets/${r.preset_id}`).catch(() => null);
  }
  for (const t of ["meet_event", "meet_file", "meet_presence", "meet_session", "meet_recording", "meet_participant", "meet_preset", "meet_meeting"]) {
    await db.prepare(`DELETE FROM ${t} WHERE company_id = ?`).bind(companyId).run().catch((e) => console.log(`meet forget ${t} failed`, String(e).slice(0, 120)));
  }
}
