# Booking app: the founder's calendar

Part of the booking app template (SKILL.md of this skill): apps/book/calendar.js, copied exactly.

## apps/book/calendar.js

```js
// The times the founder is busy, and the bookings in their own calendar.
// With config.js calendar the platform reads and writes the calendars they
// connected on their account page: the app gets only when they are busy,
// never what it is. Without it: busy times from env.BUSY_ICAL_URL.
import CONFIG from "./config.js";
import { parseBusy, roomLink } from "./lib.js";

const DAY = 86400000;
const HOUR = 3600000;
const WAIT = 15000; // for one answer of the calendar
const iso = (ms) => new Date(ms).toISOString();

async function ask(body) {
  const person = typeof CONFIG.calendar === "string" ? { person: CONFIG.calendar } : {};
  const res = await fetch("https://firmkit.ai/_calendar", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, ...person }),
    signal: AbortSignal.timeout(WAIT)
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out.error || "the calendar answered " + res.status), { reason: out.reason });
  return out;
}

export const hasBusy = (env) => !!(CONFIG.calendar || env.BUSY_ICAL_URL);

// [start, end] of the busy times between from and until
export async function busyTimes(app, from, until) {
  if (!CONFIG.calendar) {
    const res = await fetch(app.env.BUSY_ICAL_URL.replace(/^webcal:/i, "https:"), { headers: { accept: "text/calendar" } });
    if (!res.ok) throw new Error("the calendar answered " + res.status);
    const text = await res.text();
    if (!text.includes("BEGIN:VCALENDAR")) throw new Error("that address isn't an iCal feed");
    return parseBusy(text, CONFIG.timeZone, from, until);
  }
  const busy = [];
  // 60 days a time; can_book: may bookings go in it?
  for (let a = from; a < until; a += 60 * DAY) {
    const r = await ask({ do: "busy", from: iso(a), to: iso(Math.min(until, a + 60 * DAY)) });
    busy.push(...r.busy.map((b) => [Date.parse(b.start), Date.parse(b.end)]));
    app.meta("can_book", r.canBook ? "1" : "");
  }
  app.meta("calendar_told", "");
  app.meta("calendar_read", String(Date.now()));
  return busy;
}

// Times are only offered while their calendar was read in the last hour: an
// older or missing answer would offer times that are taken
export const mayOffer = (app) => !CONFIG.calendar || Date.now() - Number(app.meta("calendar_read") || 0) < HOUR;

// The founder hears once that nobody can book until their calendar is back
export async function notRead(app, e) {
  console.error("busy times not read: " + (e?.message || e));
  if (!CONFIG.calendar || (mayOffer(app) && !["reconnect", "none"].includes(e?.reason)) || !CONFIG.ownerEmail || !app.env.RESEND_KEY || app.meta("calendar_told")) return;
  app.meta("calendar_told", "1");
  await app.mail(CONFIG.ownerEmail, "Your booking page can't read your calendar", "An hour after its last look it offers no times, so nobody can book over your own appointments. See what is wrong, and connect it again if it asks: https://firmkit.ai/account#calendars");
}

// Do bookings go into the founder's own calendar?
export const inCalendar = (app) => !!CONFIG.calendar && app.meta("can_book") === "1";

// Does the founder's mail need the invite? Not when their calendar is right
export const needsInvite = (app, b, kind) => !inCalendar(app) || (kind === "cancelled" ? !!b.calendar_id : !b.calendar_id || b.calendar_id === "no");

// A confirmed booking into it, a cancelled one out of it: this one, or (the
// cron) some that failed before. The key makes a second try the same
// appointment. What the calendar will never take isn't tried again: 'no'.
export async function toCalendar(app, id = null) {
  if (!inCalendar(app)) return;
  const rows = app.sql
    .exec("SELECT * FROM booking WHERE end_ms > ? AND (? IS NULL OR id = ?) AND ((status = 'confirmed' AND calendar_id IS NULL) OR (status = 'cancelled' AND calendar_id IS NOT NULL AND calendar_id != 'no')) ORDER BY random() LIMIT 10", Date.now(), id, id)
    .toArray();
  for (const b of rows) {
    let at = null;
    try {
      if (b.status === "confirmed") {
        const r = await ask({
          do: "book",
          key: b.id,
          start: iso(b.start_ms),
          end: iso(b.end_ms),
          title: `${b.name} (${CONFIG.title})`,
          location: roomLink(b, CONFIG) || CONFIG.location,
          notes: [b.email, b.note, `${b.origin}/booking/${b.id}?t=${b.token}`].filter(Boolean).join("\n\n"),
          overlap: true // it is confirmed, so it goes in
        });
        at = r.booking || "preview"; // (a preview adds nothing)
      } else {
        await ask({ do: "cancel", booking: b.calendar_id }).catch((e) => {
          if (e.reason !== "gone") throw e;
        });
        app.meta("busy_at", "0"); // its time is free: read them again
      }
      app.sql.exec("UPDATE booking SET calendar_id = ? WHERE id = ?", at, b.id);
    } catch (e) {
      console.error(`booking ${b.id} (${b.status}) not in step with the calendar: ${e?.message || e}`);
      if (e.reason === "no") app.sql.exec("UPDATE booking SET calendar_id = 'no' WHERE id = ?", b.id);
    }
  }
}
```
