# Booking app: time zones, busy times and invites

Part of the booking app template (SKILL.md of this skill): apps/book/lib.js, copied exactly.

## apps/book/lib.js

```js
// Time zones, free slots, busy times from an iCal feed, .ics invites, a
// booking's video room and Stripe's webhook signature. No state here:
// index.js has the database.
const MIN = 60000;
const DAY = 86400000;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ICS_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const fmts = new Map();

export function validZone(tz) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return !!tz;
  } catch {
    return false;
  }
}

// Minutes the zone is ahead of UTC at this moment
function offset(tz, ms) {
  let f = fmts.get(tz);
  if (!f) fmts.set(tz, (f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })));
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = +x.value;
  return (Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(ms / 1000) * 1000) / MIN;
}

// The moment of a wall-clock time in a zone (month 1-12; days may overflow)
export function zoned(tz, y, mo, d, h = 0, mi = 0) {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const t = wall - offset(tz, wall) * MIN;
  return wall - offset(tz, t) * MIN;
}

// The wall clock in a zone, as the UTC fields of a Date
const wallClock = (tz, ms) => new Date(ms + offset(tz, ms) * MIN);
const toMin = (s) => {
  const [h, m] = s.trim().split(":");
  return +h * 60 + (+m || 0);
};

// Start times (ms) open for booking: the weekly hours in the founder's zone,
// at least minNoticeHours from now, and no taken time ([start, end] list)
// within bufferMinutes. from/to narrow the range (one slot: from = to).
export function freeSlots(cfg, taken, now, from = now, to = Infinity) {
  const len = cfg.slotMinutes * MIN;
  const buf = (cfg.bufferMinutes || 0) * MIN;
  const first = Math.max(from, now + (cfg.minNoticeHours || 0) * 3600000);
  const last = Math.min(to, now + cfg.daysAhead * DAY);
  const out = [];
  if (first > last) return out;
  const w = wallClock(cfg.timeZone, first);
  const days = Math.ceil((last - first) / DAY) + 1;
  for (let i = 0; i <= days; i++) {
    const date = new Date(Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate() + i, 12));
    for (const range of cfg.hours[DAYS[date.getUTCDay()]] || []) {
      const [a, b] = range.split("-").map(toMin);
      for (let m = a; m + cfg.slotMinutes <= b; m += cfg.slotMinutes) {
        const s = zoned(cfg.timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), Math.floor(m / 60), m % 60);
        if (s < first || s > last) continue;
        if (!taken.some(([ts, te]) => s < te + buf && s + len > ts - buf)) out.push(s);
      }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

// ---------- Busy times from an iCalendar feed ----------

const zoneOf = (params, tz) => {
  const z = String(params.TZID || "").replace(/^"|"$/g, "");
  return validZone(z) ? z : tz;
};

// A DATE or DATE-TIME value: { ms, allDay }
function icsTime(v, params, tz) {
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) return { ms: zoned(tz, +m[1], +m[2], +m[3]), allDay: true };
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  if (m[7]) return { ms: Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]), allDay: false };
  return { ms: zoned(zoneOf(params, tz), +m[1], +m[2], +m[3], +m[4], +m[5]), allDay: false };
}

function duration(v) {
  const m = /^[+-]?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v || "");
  return m ? ((+m[1] || 0) * 7 * DAY + (+m[2] || 0) * DAY + (+m[3] || 0) * 3600000 + (+m[4] || 0) * MIN + (+m[5] || 0) * 1000) : 0;
}

// Start times of an event from `from` to `until`: its RRULE (DAILY or
// WEEKLY, with INTERVAL, COUNT, UNTIL, BYDAY) in the event's own zone
function starts(ev, start, zone, from, until) {
  const r = Object.fromEntries(String(ev.RRULE?.value || "").split(";").filter(Boolean).map((x) => x.split("=")));
  const step = { DAILY: 1, WEEKLY: 7 }[r.FREQ];
  if (!step) return [start];
  const every = step * (+r.INTERVAL || 1);
  const count = +r.COUNT || Infinity;
  const u = r.UNTIL ? icsTime(r.UNTIL, {}, zone) : null;
  const end = u ? u.ms + (u.allDay ? DAY - 1 : 0) : Infinity;
  const w = wallClock(zone, start);
  const byDay = r.FREQ === "WEEKLY" && r.BYDAY ? r.BYDAY.split(",").map((d) => ICS_DAYS.indexOf(d.slice(-2))).filter((d) => d >= 0).sort() : null;
  // Without COUNT, skip the periods long before `from`
  let k = count === Infinity ? Math.max(0, Math.floor((from - start) / (every * DAY)) - 1) : 0;
  const out = [];
  for (let n = 0; k < 100000; k++) {
    for (const d of byDay ? byDay.map((x) => x - w.getUTCDay()) : [0]) {
      if (k === 0 && d < 0) continue;
      const t = zoned(zone, w.getUTCFullYear(), w.getUTCMonth() + 1, w.getUTCDate() + k * every + d, w.getUTCHours(), w.getUTCMinutes());
      if (t > end || n >= count || t > until) return out;
      n++;
      out.push(t);
    }
  }
  return out;
}

// [start, end] of the busy times in an .ics text between from and until
export function parseBusy(text, tz, from, until) {
  const events = [];
  let ev = null;
  for (const line of text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (line === "BEGIN:VEVENT") ev = { EXDATE: [] };
    else if (line === "END:VEVENT") ev && events.push(ev), (ev = null);
    else if (ev) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const [name, ...ps] = line.slice(0, i).split(";");
      const params = Object.fromEntries(ps.map((p) => [p.split("=")[0].toUpperCase(), p.split("=").slice(1).join("=")]));
      const value = line.slice(i + 1);
      const key = name.toUpperCase();
      if (key === "EXDATE") ev.EXDATE.push(...value.split(",").map((v) => icsTime(v, params, tz)?.ms));
      else ev[key] = { value, params };
    }
  }
  // Moved or changed occurrences of a recurring event replace the original
  const moved = new Set();
  for (const e of events) if (e["RECURRENCE-ID"] && e.UID) moved.add(e.UID.value + "|" + icsTime(e["RECURRENCE-ID"].value, e["RECURRENCE-ID"].params, tz)?.ms);
  const out = [];
  for (const e of events) {
    if (!e.DTSTART || e.STATUS?.value === "CANCELLED" || e.TRANSP?.value === "TRANSPARENT") continue;
    const s = icsTime(e.DTSTART.value, e.DTSTART.params, tz);
    if (!s) continue;
    const zone = s.allDay ? tz : zoneOf(e.DTSTART.params, tz);
    const end = e.DTEND ? icsTime(e.DTEND.value, e.DTEND.params, tz)?.ms : null;
    const len = end != null ? end - s.ms : e.DURATION ? duration(e.DURATION.value) : s.allDay ? DAY : 0;
    for (const t of e["RECURRENCE-ID"] ? [s.ms] : starts(e, s.ms, zone, from, until)) {
      if (e.EXDATE.includes(t) || (!e["RECURRENCE-ID"] && moved.has(e.UID?.value + "|" + t))) continue;
      if (t < until && t + len > from && len > 0) out.push([t, t + len]);
    }
  }
  return out;
}

// ---------- .ics invites ----------

const text = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const quoted = (s) => '"' + String(s ?? "").replace(/["\r\n]/g, "'") + '"';
export const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// Lines of at most 75 bytes, continued with a space (RFC 5545)
function fold(line) {
  const enc = new TextEncoder();
  let out = "", n = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (n + b > 74) (out += "\r\n "), (n = 1);
    out += ch;
    n += b;
  }
  return out;
}

const calendar = (method, events) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Booking page//EN", "CALSCALE:GREGORIAN", "METHOD:" + method, ...events, "END:VCALENDAR"].map(fold).join("\r\n") + "\r\n";

function event(b, cfg, cancelled) {
  const room = cancelled ? null : roomLink(b, cfg);
  return [
    "BEGIN:VEVENT",
    "UID:" + b.id + "@booking",
    "SEQUENCE:" + (cancelled ? 1 : 0),
    "DTSTAMP:" + stamp(Date.now()),
    "DTSTART:" + stamp(b.start_ms),
    "DTEND:" + stamp(b.end_ms),
    "SUMMARY:" + text(cfg.title + " (" + cfg.business + ", " + b.name + ")"),
    "DESCRIPTION:" + text((b.note ? b.note + "\n\n" : "") + (room ? "Join the call: " + room + "\n\n" : "") + "Booking: " + b.origin + "/booking/" + b.id + "?t=" + b.token),
    "LOCATION:" + text(room || cfg.location),
    cfg.ownerEmail ? "ORGANIZER;CN=" + quoted(cfg.business) + ":mailto:" + cfg.ownerEmail : null,
    "ATTENDEE;CN=" + quoted(b.name) + ";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:" + b.email,
    "STATUS:" + (cancelled ? "CANCELLED" : "CONFIRMED"),
    "END:VEVENT"
  ].filter(Boolean);
}

// One booking's invite (REQUEST), or its cancellation (CANCEL). Without the
// founder's address there is no organizer: then a plain calendar entry.
export function invite(b, cfg) {
  const cancelled = b.status === "cancelled";
  return calendar(cfg.ownerEmail ? (cancelled ? "CANCEL" : "REQUEST") : "PUBLISH", event(b, cfg, cancelled));
}

// The founder's calendar feed: every confirmed booking
export const feed = (bookings, cfg) => calendar("PUBLISH", ["X-WR-CALNAME:" + text(cfg.business + " bookings"), ...bookings.flatMap((b) => event(b, cfg, false))]);

export function googleLink(b, cfg) {
  const q = new URLSearchParams({ action: "TEMPLATE", text: cfg.title + " (" + cfg.business + ")", dates: stamp(b.start_ms) + "/" + stamp(b.end_ms), details: cfg.description || "", location: roomLink(b, cfg) || cfg.location || "" });
  return "https://calendar.google.com/calendar/render?" + q;
}

// ---------- A video room per booking (config.js meet; the add-meetings skill) ----------

// The room's address: the meet app's /r/<meeting id>, or null
export const roomLink = (b, cfg) => (cfg.meet?.url && b.meeting_id ? cfg.meet.url.replace(/\/+$/, "") + "/r/" + b.meeting_id : null);

// A meeting for a confirmed booking (env.MEET): its id, or null. The booking
// stands without a room when none can be made.
export async function makeRoom(env, cfg, b) {
  if (!cfg.meet || !b || b.meeting_id) return b?.meeting_id || null;
  if (!env.MEET) {
    console.error(`config.js has meet, but openpolsia.json has no "meet": true: no room for booking ${b.id}`);
    return null;
  }
  try {
    return (await env.MEET.createMeeting({ title: cfg.title + " with " + b.name, notes: true, followUp: { email: b.email, name: b.name } })).id;
  } catch (e) {
    console.error(`no room for booking ${b.id}: ${e?.message || e}`);
    return null;
  }
}

// ---------- Stripe's webhook signature (Stripe-Signature: t=...,v1=...) ----------

export async function stripeSigned(body, header, secret) {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(t + "." + body)));
  const want = [...mac].map((x) => x.toString(16).padStart(2, "0")).join("");
  return parts.some(([k, v]) => k === "v1" && v?.length === want.length && [...v].reduce((d, c, i) => d | (c.charCodeAt(0) ^ want.charCodeAt(i)), 0) === 0);
}
```
