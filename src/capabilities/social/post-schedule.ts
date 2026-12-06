// When a post card goes out (cards.ts payload.scheduledAt) and how its time
// reads for the founder: "Tue 9:00 (Europe/Amsterdam)". No imports, so
// cards.ts, the views' code and the tests can all use it.
//
// - scheduledAt: an ISO time, at least a minute ahead, at most
//   MAX_SCHEDULE_DAYS away (checked when it is set; a time that passed
//   while the card waited is refused at approval).
// - timeZone: an IANA name (Europe/Amsterdam) the founder gave; the card
//   keeps it, and the last one given is the company's (knownTimeZone).
//   Without one, times read in UTC and say so.

export const MAX_SCHEDULE_DAYS = 90;
/** A scheduled time must be at least this far ahead when it is set */
export const MIN_SCHEDULE_AHEAD_MS = 60_000;

/** An IANA time zone name the runtime knows (its canonical spelling), or null. */
export function validTimeZone(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-\/]*$/.test(s)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: s }).resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** A scheduled time as given: its ISO form (UTC), or why not. */
export function parseScheduledAt(v: unknown, now = Date.now()): { at: string } | { error: string } {
  const s = typeof v === "string" ? v.trim() : "";
  // A date and a time; an offset or Z (a bare local time would be read in the runtime's zone)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    return { error: 'scheduledAt: an ISO time with its offset, e.g. "2026-12-08T09:00:00+01:00" or "2026-12-08T08:00:00Z".' };
  }
  const t = Date.parse(s);
  // A day the month doesn't have (2026-02-30) or an hour past 23: not a real time
  const [, y, mo, d, h, mi] = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/)!.map(Number);
  const real = mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate() && h <= 23 && mi <= 59;
  if (!Number.isFinite(t) || !real) return { error: "scheduledAt isn't a real time." };
  if (t < now + MIN_SCHEDULE_AHEAD_MS) return { error: "scheduledAt must be in the future (at least a minute ahead)." };
  if (t > now + MAX_SCHEDULE_DAYS * 86400_000) return { error: `scheduledAt: at most ${MAX_SCHEDULE_DAYS} days ahead.` };
  return { at: new Date(t).toISOString() };
}

/** "Tue 9:00", or "Tue 15 Dec 9:00" when it is a week or more away, in the zone. */
export function shortTime(iso: string, timeZone: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(t))
      .map((p) => [p.type, p.value])
  ) as Record<string, string>;
  const time = `${Number(parts.hour)}:${parts.minute}`;
  const far = Math.abs(t - now) >= 6 * 86400_000;
  return far ? `${parts.weekday} ${parts.day} ${parts.month} ${time}` : `${parts.weekday} ${time}`;
}

/** How a scheduled time reads: in the given zone, or UTC (zoneKnown false:
 *  the founder's zone isn't known; say so). */
export function scheduleLabel(iso: string, timeZone?: string | null, now = Date.now()): { label: string; timeZone: string; zoneKnown: boolean } {
  const tz = validTimeZone(timeZone);
  return tz ? { label: `${shortTime(iso, tz, now)} (${tz})`, timeZone: tz, zoneKnown: true } : { label: `${shortTime(iso, "UTC", now)} UTC`, timeZone: "UTC", zoneKnown: false };
}

/** The company's time zone, if the founder ever gave one: the last post
 *  card's (company DO SQL). */
export function knownTimeZone(sql: { exec(q: string, ...b: unknown[]): Iterable<any> }): string | null {
  try {
    const r = [...sql.exec("SELECT json_extract(payload, '$.timeZone') AS tz FROM card WHERE kind = 'post' AND json_valid(payload) AND json_extract(payload, '$.timeZone') IS NOT NULL ORDER BY created_at DESC LIMIT 1")][0] as { tz?: unknown } | undefined;
    return validTimeZone(r?.tz);
  } catch {
    return null;
  }
}
