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
const iso = (ms) => new Date(ms).toISOString();

async function ask(body) {
  const person = typeof CONFIG.calendar === "string" ? { person: CONFIG.calendar } : {};
  const res = await fetch("https://firmkit.ai/_calendar", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, ...person })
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
  return busy;
}

// The founder hears once that their calendar has to be connected again
export async function notRead(app, e) {
  console.error("busy times not read: " + (e?.message || e));
  if (!CONFIG.calendar || !["reconnect", "none"].includes(e?.reason) || !CONFIG.ownerEmail || !app.env.RESEND_KEY || app.meta("calendar_told")) return;
  app.meta("calendar_told", "1");
  await app.mail(CONFIG.ownerEmail, "Your booking page can't read your calendar", "Until it can, it may offer times that are taken in your calendar. Connect it again: https://firmkit.ai/account#calendars");
}

// Do bookings go into the founder's own calendar?
export const inCalendar = (app) => !!CONFIG.calendar && app.meta("can_book") === "1";

// Confirmed bookings into it, cancelled ones out of it. What fails, the cron
// tries again. The key makes a second try the same appointment.
export async function toCalendar(app) {
  if (!inCalendar(app)) return;
  const rows = app.sql.exec("SELECT * FROM booking WHERE end_ms > ? AND ((status = 'confirmed' AND calendar_id IS NULL) OR (status = 'cancelled' AND calendar_id IS NOT NULL)) ORDER BY start_ms LIMIT 20", Date.now()).toArray();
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
      console.error(`booking ${b.id} (${b.status}) not in step with the calendar yet: ${e?.message || e}`);
    }
  }
}
```
