# Meet app: the server

Part of the meet app template (SKILL.md of this skill): apps/meet/index.js, copied exactly.

## apps/meet/index.js

```js
// Video calls on the platform's env.MEET (Cloudflare RealtimeKit): the
// company room at "/" (one meeting, made on first use and kept here), any
// meeting of the company at /r/<meeting id> (the booking app makes one per
// booking). Hosts sign in (config.js hosts) and let guests in from the
// waiting room. Recording is off until a host starts it, and runs only while
// at least two people are in the call (page.js, company()); while it records,
// everyone sees it and anyone in the call can stop it. The platform writes
// out the recording itself, so the transcript and the summary hold only what
// was said while it recorded, nothing from before.
// After a recorded call the platform writes the notes (notes: true).
import { DurableObject } from "cloudflare:workers";
import { handleAuth, getUser } from "./__openpolsia.js";
import CONFIG from "./config.js";
import { roomPage, message, TEXT } from "./page.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const PER_VISITOR_DAY = 30; // joins a day from one visitor (IP, hashed)
const ROOM_JOINS = 450; // a meeting holds 500 participants: a fresh room before that, when it's quiet
const RECENT = 4 * HOUR; // a guest who joined this long ago is still in "this call"
const MEETING = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const json = (v, status = 200) => Response.json(v, { status, headers: { "cache-control": "no-store" } });
const newId = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const same = (a, b) => typeof a === "string" && a.length === b.length && [...a].reduce((d, c, i) => d | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
const validEmail = (e) => e.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(e);
const isHost = (email) => !!email && (CONFIG.hosts || []).map((h) => String(h).trim().toLowerCase()).includes(String(email).toLowerCase());

// env.MEET answers errors as plain Errors in words: what the visitor sees
function trouble(e) {
  const m = String(e?.message || e);
  if (/is full/i.test(m)) return { status: 409, error: m };
  if (/daily limit/i.test(m)) return { status: 429, error: TEXT.closedToday };
  if (/busy|too many/i.test(m)) return { status: 429, error: TEXT.busy };
  if (/no meeting/i.test(m)) return { status: 404, error: TEXT.noCall };
  return { status: 503, error: TEXT.failed };
}

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS room (key TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, joins INTEGER NOT NULL DEFAULT 0, last_ms INTEGER NOT NULL, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS joined (meeting_id TEXT NOT NULL, participant_id TEXT NOT NULL, custom_id TEXT, name TEXT NOT NULL, email TEXT, host INTEGER NOT NULL, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS joined_meeting ON joined (meeting_id, created_ms);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS visitor_day (day TEXT NOT NULL, who TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, who))`);
    if (!this.sql.exec("PRAGMA table_info(joined)").toArray().some((c) => c.name === "custom_id")) this.sql.exec("ALTER TABLE joined ADD COLUMN custom_id TEXT");
  }

  async fetch(request) {
    // Sign-in (Google or an email link, the platform's): the hosts only
    const auth = await handleAuth(request, this.env, { name: CONFIG.business, allowed: async (email) => isHost(email) });
    if (auth) return auth;
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;
    if (!this.env.MEET) {
      console.error('openpolsia.json needs "meet": true');
      return message(TEXT.failed, TEXT.failed, 503);
    }
    // /?r=<id> (the website's /meet keeps the query): that meeting's room
    const r = url.searchParams.get("r");
    if (m === "GET" && p === "/" && r && MEETING.test(r)) return Response.redirect(`${url.origin}/r/${r}`, 302);
    if (m === "GET" && p === "/") return this.page(request, "");
    const one = /^\/r\/([0-9a-f-]{36})$/.exec(p);
    if (m === "GET" && one && MEETING.test(one[1])) return this.page(request, one[1]);
    if (m === "POST" && p === "/api/join") return this.join(request);
    if (m === "POST" && p === "/api/record") return this.record(request);
    return message("Not found", "This page doesn't exist.", 404);
  }

  // The signed-in host (checked on every request: an address taken out of
  // config.js hosts is out at once), or null
  async host(request) {
    const user = await getUser(request, this.env);
    return user && isHost(user.email) ? user : null;
  }

  async page(request, meetingId) {
    const host = await this.host(request);
    let title = CONFIG.title;
    if (meetingId) {
      try {
        title = (await this.env.MEET.getMeeting(meetingId)).title || title;
      } catch (e) {
        const t = trouble(e);
        if (t.status !== 404) console.error(`meeting ${meetingId} not read: ${e?.message || e}`);
        return message(t.status === 404 ? "Not found" : CONFIG.title, t.error, t.status);
      }
    }
    return roomPage(CONFIG, { room: meetingId, title, host, path: meetingId ? `/r/${meetingId}` : "/" });
  }

  meta(key, value) {
    if (value !== undefined) this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
    return this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  // The company room: its meeting, made on first use (once, also when
  // several people arrive at the same time)
  async companyRoom(fresh = false) {
    const row = this.sql.exec("SELECT * FROM room WHERE key = 'main'").toArray()[0];
    const quiet = row && Date.now() - row.last_ms > 2 * HOUR;
    if (row && !fresh && !(row.joins >= ROOM_JOINS && quiet)) return row.meeting_id;
    this.making ??= (async () => {
      try {
        const m = await this.env.MEET.createMeeting({ title: CONFIG.title, record_on_start: false, transcribe_on_end: false, summarize_on_end: false, notes: true });
        const now = Date.now();
        this.sql.exec("INSERT INTO room (key, meeting_id, joins, last_ms, created_ms) VALUES ('main', ?, 0, ?, ?) ON CONFLICT(key) DO UPDATE SET meeting_id = excluded.meeting_id, joins = 0, last_ms = excluded.last_ms, created_ms = excluded.created_ms", m.id, now, now);
        console.log(`room ${m.id} made`);
        return m.id;
      } finally {
        this.making = null;
      }
    })();
    return this.making;
  }

  roomId() {
    return this.sql.exec("SELECT meeting_id FROM room WHERE key = 'main'").toArray()[0]?.meeting_id || null;
  }

  // At most PER_VISITOR_DAY joins a day from one visitor (IP, hashed)
  async visitorAllowed(request) {
    const dayKey = new Date().toISOString().slice(0, 10);
    const salt = this.meta("salt") || this.meta("salt", newId(24));
    const ip = request.headers.get("cf-connecting-ip") || "";
    const hash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + dayKey + ip))).slice(0, 24);
    this.sql.exec("DELETE FROM visitor_day WHERE day < ?", dayKey);
    this.sql.exec("INSERT INTO visitor_day (day, who, n) VALUES (?, ?, 0) ON CONFLICT DO NOTHING", dayKey, hash);
    return this.sql.exec("UPDATE visitor_day SET n = n + 1 WHERE day = ? AND who = ? AND n < ? RETURNING n", dayKey, hash, PER_VISITOR_DAY).toArray().length > 0;
  }

  // A join ticket: proof that this browser joined this meeting as this
  // participant (signed with AUTH_SECRET, valid as long as its token)
  async sign(text) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(this.env.AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  }
  async ticket(meetingId, participantId) {
    const exp = Date.now() + DAY;
    return `${participantId}.${exp}.${await this.sign(`meet-ticket|${meetingId}|${participantId}|${exp}`)}`;
  }
  async ticketOk(meetingId, t) {
    const [pid, exp, sig] = String(t || "").split(".");
    if (!pid || !/^[A-Za-z0-9_-]{1,100}$/.test(pid) || !(Number(exp) > Date.now()) || !sig) return null;
    return same(sig, await this.sign(`meet-ticket|${meetingId}|${pid}|${exp}`)) ? pid : null;
  }

  // POST /api/join { room: "" (the company room) or a meeting id, as: "host" | "guest", name, email }
  async join(request) {
    let f = {};
    try {
      f = await request.json();
    } catch {}
    const room = String(f.room || "");
    if (room && !MEETING.test(room)) return json({ error: TEXT.noCall }, 404);
    const asHost = f.as === "host";
    let name, email, preset, custom;
    if (asHost) {
      const user = await this.host(request);
      if (!user) return json({ error: TEXT.signInFirst, login: `/auth/login?next=${encodeURIComponent(room ? `/r/${room}` : "/")}` }, 401);
      name = CONFIG.hostName || user.name || CONFIG.business;
      email = user.email;
      preset = "group_call_host";
      custom = "host-" + hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(user.email))).slice(0, 16);
    } else {
      name = String(f.name || "").trim().slice(0, 60);
      email = String(f.email || "").trim().toLowerCase();
      if (!name) return json({ error: TEXT.nameNeeded }, 400);
      if (email && !validEmail(email)) return json({ error: TEXT.emailBad }, 400);
      preset = "group_call_guest"; // the waiting room: a host lets them in
      custom = "guest-" + newId(16);
    }
    if (!(await this.visitorAllowed(request))) return json({ error: TEXT.tooMany }, 429);
    let meetingId = room;
    let p;
    try {
      meetingId ||= await this.companyRoom();
      try {
        p = await this.env.MEET.addParticipant(meetingId, { name, preset_name: preset, custom_participant_id: custom });
      } catch (e) {
        // The company room took its 500 participants: a fresh one
        if (room || !/the most one meeting can have/.test(String(e?.message))) throw e;
        meetingId = await this.companyRoom(true);
        p = await this.env.MEET.addParticipant(meetingId, { name, preset_name: preset, custom_participant_id: custom });
      }
    } catch (e) {
      const t = trouble(e);
      console.error(`join ${meetingId || "room"} failed: ${e?.message || e}`);
      return json({ error: t.error }, t.status);
    }
    const now = Date.now();
    this.sql.exec("INSERT INTO joined (meeting_id, participant_id, custom_id, name, email, host, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)", meetingId, p.id, custom, name, email || null, asHost ? 1 : 0, now);
    this.sql.exec("UPDATE room SET joins = joins + 1, last_ms = ? WHERE meeting_id = ?", now, meetingId);
    return json({ token: p.token, meetingId, participantId: p.id, ticket: await this.ticket(meetingId, p.id), host: asHost });
  }

  // Who is in the call now (custom ids; the platform knows from
  // RealtimeKit's events, a few seconds late: seen is who the host's page
  // sees there already), or null when it doesn't know anyone yet
  async inCall(meetingId, seen) {
    const r = await this.env.MEET.inCall(meetingId);
    const ids = new Set([...(r?.people || []).map((x) => x.customParticipantId), ...(Array.isArray(seen) ? seen.slice(0, 50).map(String) : [])].filter(Boolean));
    return ids.size ? ids : null;
  }

  // The recording in progress, or null
  async activeRecording(meetingId) {
    try {
      const r = await this.env.MEET.activeRecording(meetingId);
      return r && r.id && ["INVOKED", "RECORDING", "PAUSED"].includes(r.status) ? r : null;
    } catch (e) {
      if (/not found/i.test(String(e?.message))) return null;
      throw e;
    }
  }

  // POST /api/record { meetingId, action: "start" | "stop" | "status", ticket, people, alone, sync }
  // people: who the host's page sees in the call (custom ids); alone: the
  // page stops it because nobody else is in the call; sync: only go along
  // with a recording that runs already, never start one
  async record(request) {
    let f = {};
    try {
      f = await request.json();
    } catch {}
    const meetingId = String(f.meetingId || "");
    if (!MEETING.test(meetingId)) return json({ error: TEXT.noCall }, 404);
    const host = await this.host(request);
    try {
      if (f.action === "start") {
        if (!host) return json({ error: TEXT.hostOnly }, 403);
        if (!(await this.activeRecording(meetingId))) {
          if (f.sync === true) return json({ recording: false });
          await this.env.MEET.startRecording(meetingId);
        }
        // The follow-up, in the company room only (a booking's room keeps
        // the booker's address): the latest guest with an address who is
        // in the call now (not someone who only reached the waiting room),
        // else nobody (the room is shared by every call)
        let followUp;
        if (meetingId === this.roomId()) {
          const here = await this.inCall(meetingId, f.people);
          const rows = this.sql.exec("SELECT custom_id, name, email FROM joined WHERE meeting_id = ? AND host = 0 AND email IS NOT NULL AND created_ms > ? ORDER BY created_ms DESC LIMIT 50", meetingId, Date.now() - RECENT).toArray();
          const g = here ? rows.find((r) => here.has(r.custom_id)) : null;
          followUp = g ? { email: g.email, name: g.name } : null;
        }
        await this.env.MEET.updateMeeting(meetingId, { transcribe_on_end: true, summarize_on_end: true, ...(followUp !== undefined ? { followUp } : {}) });
        console.log(`recording ${meetingId}: started by ${host.email}`);
        return json({ recording: true });
      }
      if (f.action === "status") {
        if (!host && !(await this.ticketOk(meetingId, f.ticket))) return json({ error: TEXT.inCallOnly }, 403);
        return json({ recording: !!(await this.activeRecording(meetingId)) });
      }
      if (f.action === "stop") {
        // Anyone in this call (their ticket, and in the call now: not someone
        // left in the waiting room), or a host
        if (!host) {
          const pid = await this.ticketOk(meetingId, f.ticket);
          if (!pid) return json({ error: TEXT.inCallOnly }, 403);
          const here = await this.inCall(meetingId);
          const who = this.sql.exec("SELECT custom_id FROM joined WHERE meeting_id = ? AND participant_id = ?", meetingId, pid).toArray()[0];
          // (the platform knows nobody yet: the ticket is enough)
          if (!here) console.log(`recording ${meetingId}: nobody known in the call, stopped on a ticket alone`);
          if (here && !(who && here.has(who.custom_id))) return json({ error: TEXT.inCallOnly }, 403);
          // A guest's page that lost sight of the others doesn't stop it for them
          if (f.alone === true && here && here.size > 1) return json({ recording: true });
        }
        // What was recorded until now is written out; a next recording only
        // when a host starts it
        await this.env.MEET.updateMeeting(meetingId, { transcribe_on_end: false, summarize_on_end: false });
        const active = await this.activeRecording(meetingId);
        if (active) await this.env.MEET.stopRecording(active.id);
        console.log(`recording ${meetingId}: stopped ${f.alone === true ? "(one person left in the call)" : `by ${host ? host.email : "a participant"}`}`);
        return json({ recording: false, was: !!active });
      }
      return json({ error: TEXT.error }, 400);
    } catch (e) {
      const t = trouble(e);
      console.error(`recording ${meetingId} ${f.action}: ${e?.message || e}`);
      return json({ error: t.error }, t.status);
    }
  }
}
```
