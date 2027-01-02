// iCalendar (RFC 5545) for the CalDAV calendars (caldav.ts): reading the
// appointments of a time window out of .ics text, repeating ones written out
// here (not every server does it), and writing one of ours. Also the time
// zone arithmetic the other calendars use. No library: the Worker has none
// for it, and what calendars send is this much.
//
// A rule with a part we don't know (BYWEEKNO, BYYEARDAY, every hour) is read
// without that part: it can show an appointment too many, never one too few.

export interface IcsEvent {
  uid: string;
  start: number;
  end: number;
  allDay: boolean;
  title: string;
  location: string;
  notes: string;
  /** It takes the time (not "free", not cancelled, not declined by them) */
  busy: boolean;
  repeats: boolean;
  /** Somebody besides them is invited, or invited them */
  guests: boolean;
  hidden: boolean;
}

const DAY = 86_400_000;
/** Periods of one rule walked at most: 55 years of days */
const MOST_PERIODS = 20_000;

// ---------- Time zones ----------

const formats = new Map<string, Intl.DateTimeFormat>();
function formatOf(tz: string): Intl.DateTimeFormat {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    if (formats.size > 200) formats.clear();
    formats.set(tz, f);
  }
  return f;
}
export function validZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try {
    formatOf(tz);
    return true;
  } catch {
    return false;
  }
}
/** The clock on the wall there at this moment, as if it were UTC */
export function wallOf(ms: number, tz: string): number {
  const p: Record<string, number> = {};
  for (const x of formatOf(tz).formatToParts(ms)) if (x.type !== "literal") p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
/** The moment the clock there shows this (a time the clock skips: the hour after) */
export function fromWall(wall: number, tz: string): number {
  const first = wall - (wallOf(wall, tz) - wall);
  const off = wallOf(first, tz) - first;
  const ms = wall - off;
  return wallOf(ms, tz) === wall ? ms : Math.max(first, ms);
}

/** Outlook's names, in invitations that came from it */
const WINDOWS: Record<string, string> = {
  "W. Europe Standard Time": "Europe/Amsterdam", "Romance Standard Time": "Europe/Paris", "Central Europe Standard Time": "Europe/Budapest", "Central European Standard Time": "Europe/Warsaw",
  "GMT Standard Time": "Europe/London", "Greenwich Standard Time": "Africa/Abidjan", "E. Europe Standard Time": "Europe/Chisinau", "FLE Standard Time": "Europe/Helsinki", "GTB Standard Time": "Europe/Athens",
  "Turkey Standard Time": "Europe/Istanbul", "Russian Standard Time": "Europe/Moscow", "South Africa Standard Time": "Africa/Johannesburg", "Namibia Standard Time": "Africa/Windhoek", "W. Central Africa Standard Time": "Africa/Lagos",
  "E. Africa Standard Time": "Africa/Nairobi", "Egypt Standard Time": "Africa/Cairo", "Israel Standard Time": "Asia/Jerusalem", "Arabian Standard Time": "Asia/Dubai", "Arab Standard Time": "Asia/Riyadh",
  "India Standard Time": "Asia/Kolkata", "Pakistan Standard Time": "Asia/Karachi", "Bangladesh Standard Time": "Asia/Dhaka", "SE Asia Standard Time": "Asia/Bangkok", "Singapore Standard Time": "Asia/Singapore",
  "China Standard Time": "Asia/Shanghai", "Taipei Standard Time": "Asia/Taipei", "Tokyo Standard Time": "Asia/Tokyo", "Korea Standard Time": "Asia/Seoul", "AUS Eastern Standard Time": "Australia/Sydney",
  "E. Australia Standard Time": "Australia/Brisbane", "AUS Central Standard Time": "Australia/Darwin", "Cen. Australia Standard Time": "Australia/Adelaide", "W. Australia Standard Time": "Australia/Perth", "New Zealand Standard Time": "Pacific/Auckland",
  "Eastern Standard Time": "America/New_York", "Central Standard Time": "America/Chicago", "Mountain Standard Time": "America/Denver", "US Mountain Standard Time": "America/Phoenix", "Pacific Standard Time": "America/Los_Angeles",
  "Alaskan Standard Time": "America/Anchorage", "Hawaiian Standard Time": "Pacific/Honolulu", "Atlantic Standard Time": "America/Halifax", "Canada Central Standard Time": "America/Regina", "E. South America Standard Time": "America/Sao_Paulo",
  "Argentina Standard Time": "America/Buenos_Aires", "SA Pacific Standard Time": "America/Bogota", "Central Standard Time (Mexico)": "America/Mexico_City", "UTC": "UTC"
};
function zoneOf(name: string, locations: Map<string, string>, tz: string): string {
  const n = name.replace(/^"|"$/g, "");
  for (const z of [n, locations.get(n), WINDOWS[n], n.match(/([A-Za-z_]+\/[A-Za-z_+\-0-9]+(?:\/[A-Za-z_]+)?)$/)?.[1]]) if (validZone(z)) return z;
  return tz;
}

// ---------- Reading ----------

interface Line {
  name: string;
  params: Record<string, string>;
  value: string;
}
function lineOf(raw: string): Line | null {
  // The value starts at the first ":" outside quotes
  let quoted = false;
  let at = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '"') quoted = !quoted;
    else if (raw[i] === ":" && !quoted) {
      at = i;
      break;
    }
  }
  if (at < 1) return null;
  const [name, ...ps] = raw.slice(0, at).match(/(?:[^;"]|"[^"]*")+/g) ?? [""];
  const params: Record<string, string> = {};
  for (const p of ps) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: raw.slice(at + 1) };
}
const unfold = (text: string) => text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
const plain = (v: string | undefined, max: number) =>
  (v ?? "").replace(/\\([nN,;\\])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c)).slice(0, max);

interface When {
  wall: number;
  /** null: UTC already */
  tz: string | null;
  date: boolean;
}
function whenOf(l: Line, locations: Map<string, string>, tz: string, value = l.value): When | null {
  const m = value.trim().match(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?$/);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  return { wall, date: !m[4], tz: m[7] ? null : l.params.TZID ? zoneOf(l.params.TZID, locations, tz) : tz };
}
const msOf = (w: When) => (w.tz ? fromWall(w.wall, w.tz) : w.wall);

function durationMs(v: string): number | null {
  const m = v.trim().match(/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  return m ? ((+(m[1] ?? 0) * 7 + +(m[2] ?? 0)) * 24 * 3600 + +(m[3] ?? 0) * 3600 + +(m[4] ?? 0) * 60 + +(m[5] ?? 0)) * 1000 : null;
}

const WEEK = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const numbers = (v: string | undefined) => (v ? v.split(",").map(Number).filter((n) => Number.isInteger(n) && n !== 0) : []);

/** The starts (wall clock) a rule gives up to `until`, the first is the appointment's own */
export function repeat(rule: string, first: number, until: number, toWall: (utc: number) => number = (x) => x): number[] {
  const r: Record<string, string> = {};
  for (const p of rule.toUpperCase().split(";")) {
    const [k, v] = p.split("=");
    if (v) r[k] = v;
  }
  const every = Math.max(1, Math.floor(Number(r.INTERVAL)) || 1);
  const count = Math.floor(Number(r.COUNT)) || Infinity;
  const u = r.UNTIL?.match(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?$/);
  const ends = u ? (u[4] ? (u[7] ? toWall(Date.UTC(+u[1], +u[2] - 1, +u[3], +u[4], +u[5], +u[6])) : Date.UTC(+u[1], +u[2] - 1, +u[3], +u[4], +u[5], +u[6])) : Date.UTC(+u[1], +u[2] - 1, +u[3]) + DAY - 1) : Infinity;
  const months = numbers(r.BYMONTH);
  const monthDays = numbers(r.BYMONTHDAY);
  const setPos = numbers(r.BYSETPOS);
  const byDay = (r.BYDAY ? r.BYDAY.split(",") : []).map((d) => ({ nth: parseInt(d, 10) || 0, day: WEEK.indexOf(d.slice(-2)) })).filter((d) => d.day >= 0);
  const time = ((first % DAY) + DAY) % DAY;
  const start = first - time;
  const s = new Date(start);
  const [Y, M, D] = [s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()];

  const length = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const inMonth = (y: number, m: number): number[] => {
    const n = length(y, m);
    const all = Array.from({ length: n }, (_, i) => i + 1);
    const firstDay = new Date(Date.UTC(y, m, 1)).getUTCDay();
    let days: number[];
    if (!monthDays.length && !byDay.length) days = D <= n ? [D] : [];
    else
      days = all.filter((d) => {
        if (monthDays.length && !monthDays.some((x) => (x > 0 ? x : n + 1 + x) === d)) return false;
        if (!byDay.length) return true;
        const wd = (firstDay + d - 1) % 7;
        return byDay.some((b) => b.day === wd && (!b.nth || (b.nth > 0 ? Math.ceil(d / 7) === b.nth : Math.ceil((n + 1 - d) / 7) === -b.nth)));
      });
    return days.map((d) => Date.UTC(y, m, d));
  };
  const inYear = (y: number): number[] => {
    // "The last Monday of May", or of the year when no month is named
    if (months.length || !byDay.some((b) => b.nth)) return (months.length ? months.map((m) => m - 1) : byDay.length || monthDays.length ? [...Array(12).keys()] : [M]).flatMap((m) => inMonth(y, m));
    const out: number[] = [];
    for (const b of byDay) {
      const days: number[] = [];
      for (let d = Date.UTC(y, 0, 1); d < Date.UTC(y + 1, 0, 1); d += DAY) if (new Date(d).getUTCDay() === b.day) days.push(d);
      const at = b.nth ? days[b.nth > 0 ? b.nth - 1 : days.length + b.nth] : undefined;
      if (at !== undefined) out.push(at);
      else if (!b.nth) out.push(...days);
    }
    return out;
  };
  const wkst = Math.max(0, r.WKST ? WEEK.indexOf(r.WKST) : 1);
  const week0 = start - ((s.getUTCDay() - wkst + 7) % 7) * DAY;
  /** The days of period i, and its first day (past the end: done) */
  const period = (i: number): { from: number; days: number[] } | null => {
    const n = i * every;
    if (r.FREQ === "DAILY") {
      const d = new Date(start + n * DAY);
      const ok =
        (!months.length || months.includes(d.getUTCMonth() + 1)) &&
        (!monthDays.length || monthDays.some((x) => (x > 0 ? x : length(d.getUTCFullYear(), d.getUTCMonth()) + 1 + x) === d.getUTCDate())) &&
        (!byDay.length || byDay.some((b) => b.day === d.getUTCDay()));
      return { from: +d, days: ok ? [+d] : [] };
    }
    if (r.FREQ === "WEEKLY") {
      const from = week0 + n * 7 * DAY;
      const days = (byDay.length ? byDay.map((b) => b.day) : [s.getUTCDay()]).map((d) => from + ((d - wkst + 7) % 7) * DAY);
      return { from, days: days.filter((d) => !months.length || months.includes(new Date(d).getUTCMonth() + 1)) };
    }
    if (r.FREQ === "MONTHLY") {
      const y = Y + Math.floor((M + n) / 12);
      const m = (M + n) % 12;
      return { from: Date.UTC(y, m, 1), days: months.length && !months.includes(m + 1) ? [] : inMonth(y, m) };
    }
    if (r.FREQ === "YEARLY") return { from: Date.UTC(Y + n, 0, 1), days: inYear(Y + n) };
    return null;
  };
  const out = [first];
  // (before the year 10000: dates end there)
  for (let i = 0; i < MOST_PERIODS && out.length < count; i++) {
    const p = period(i);
    if (!p || p.from > until || p.from > ends) break;
    let days = [...new Set(p.days)].sort((a, b) => a - b);
    if (setPos.length) days = setPos.map((x) => days[x > 0 ? x - 1 : days.length + x]).filter((d): d is number => d !== undefined).sort((a, b) => a - b);
    for (const d of days) {
      const at = d + time;
      if (at <= first) continue;
      if (at > ends || at > until || out.length >= count) return out;
      out.push(at);
    }
  }
  return out;
}

interface Raw {
  lines: Line[];
  one: (name: string) => Line | undefined;
}
function events(text: string): { raws: Raw[]; locations: Map<string, string> } {
  const raws: Raw[] = [];
  const locations = new Map<string, string>();
  let cur: Line[] | null = null;
  let depth = 0;
  let zone = "";
  for (const l of unfold(text)) {
    const x = lineOf(l);
    if (!x) continue;
    const v = x.value.trim().toUpperCase();
    if (x.name === "BEGIN") {
      if (v === "VEVENT") [cur, depth] = [[], 0];
      else if (cur) depth++;
      if (v === "VTIMEZONE") zone = "";
    } else if (x.name === "END") {
      if (v === "VEVENT" && cur) {
        const lines = cur;
        raws.push({ lines, one: (n) => lines.find((y) => y.name === n) });
        cur = null;
      } else if (cur) depth--;
    } else if (cur) {
      // (an alarm's own lines aren't the appointment's)
      if (!depth) cur.push(x);
    } else if (x.name === "TZID") zone = x.value.trim();
    else if (x.name === "X-LIC-LOCATION" && zone) locations.set(zone, x.value.trim());
  }
  return { raws, locations };
}

/** The appointments between from and until in an .ics text. tz: theirs, for
 *  times without one. me: their address there, for what they declined. */
export function readIcs(text: string, from: number, until: number, tz: string, me = ""): IcsEvent[] {
  const { raws, locations } = events(text);
  const mine = me.toLowerCase();
  const address = (l: Line) => l.value.trim().toLowerCase().replace(/^mailto:/, "");
  const startOf = (r: Raw) => {
    const l = r.one("DTSTART");
    return l ? whenOf(l, locations, tz) : null;
  };
  // One date of a repeating appointment that was moved or changed by itself
  const changed = new Map<string, Set<number>>();
  for (const r of raws) {
    const l = r.one("RECURRENCE-ID");
    const w = l && whenOf(l, locations, tz);
    const uid = r.one("UID")?.value.trim() ?? "";
    if (w) changed.set(uid, (changed.get(uid) ?? new Set()).add(msOf(w)));
  }
  const out: IcsEvent[] = [];
  for (const r of raws) {
    const s = startOf(r);
    if (!s) continue;
    const uid = r.one("UID")?.value.trim().slice(0, 500) ?? "";
    const endLine = r.one("DTEND");
    const e = endLine && whenOf(endLine, locations, tz);
    const lasts = r.one("DURATION") ? durationMs(r.one("DURATION")!.value) : null;
    // A whole day's length is in days of the wall clock, another's in real time
    const long = s.date ? (e ? e.wall - s.wall : lasts ?? DAY) : e ? msOf(e) - msOf(s) : lasts ?? 0;
    const people = r.lines.filter((l) => l.name === "ATTENDEE");
    const organizer = r.one("ORGANIZER");
    const declined = !!mine && people.some((l) => address(l) === mine && l.params.PARTSTAT?.toUpperCase() === "DECLINED");
    const cancelled = r.one("STATUS")?.value.trim().toUpperCase() === "CANCELLED";
    if (cancelled) continue;
    const rule = r.one("RRULE")?.value.trim();
    const moved = !!r.one("RECURRENCE-ID");
    const base = {
      uid,
      allDay: s.date,
      title: plain(r.one("SUMMARY")?.value, 300),
      location: plain(r.one("LOCATION")?.value, 300),
      notes: plain(r.one("DESCRIPTION")?.value, 2000),
      busy: !declined && r.one("TRANSP")?.value.trim().toUpperCase() !== "TRANSPARENT",
      repeats: !!rule || moved || !!r.one("RDATE"),
      guests: people.some((l) => address(l) !== mine) || (!!organizer && people.length > 0 && address(organizer) !== mine),
      hidden: /^(PRIVATE|CONFIDENTIAL)$/.test(r.one("CLASS")?.value.trim().toUpperCase() ?? "")
    };
    const walls = [s.wall];
    if (!moved) {
      // (a day further: the window's ends are moments, these are wall clocks)
      const last = until + DAY;
      if (rule) walls.push(...repeat(rule, s.wall, last, s.tz ? (x) => wallOf(x, s.tz!) : undefined));
      for (const l of r.lines) if (l.name === "RDATE") for (const v of l.value.split(",")) {
        const w = whenOf(l, locations, tz, v.split("/")[0]);
        if (w) walls.push(s.tz ? wallOf(msOf(w), s.tz) : msOf(w));
      }
    }
    const skip = new Set(moved ? [] : changed.get(uid) ?? []);
    for (const l of r.lines) if (l.name === "EXDATE") for (const v of l.value.split(",")) {
      const w = whenOf(l, locations, tz, v);
      // A date alone takes that day's out, whatever its time
      if (w) for (const x of w.date && !s.date ? walls.filter((y) => y - (y % DAY) === w.wall) : [w.wall]) skip.add(msOf({ ...s, wall: w.date ? x : s.tz ? wallOf(msOf(w), s.tz) : msOf(w) }));
    }
    for (const wall of new Set(walls)) {
      const start = msOf({ ...s, wall });
      const end = s.date ? msOf({ ...s, wall: wall + long }) : start + long;
      if (skip.has(start) || start >= until || Math.max(end, start + 1) <= from) continue;
      out.push({ ...base, start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The .ics file has one appointment that doesn't repeat and has no guests: what we may change */
export function simpleEvent(text: string, me = ""): boolean {
  const { raws } = events(text);
  return raws.length === 1 && readIcs(text, -8.64e14, 8.64e14, "UTC", me).every((e) => !e.repeats && !e.guests) && !raws[0].one("RRULE");
}

// ---------- Writing ----------

const escaped = (v: string) => v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
/** A line of at most 75 bytes, the rest on lines that start with a space */
function folded(line: string): string {
  const out: string[] = [];
  let cur = "";
  let size = 0;
  for (const c of line) {
    const n = new TextEncoder().encode(c).length;
    if (size + n > 74) {
      out.push(cur);
      [cur, size] = [" ", 1];
    }
    cur += c;
    size += n;
  }
  return [...out, cur].join("\r\n");
}
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");

export interface NewEvent {
  start: number;
  end: number;
  title: string;
  location?: string;
  notes?: string;
}
export const writeIcs = (uid: string, e: NewEvent, now = Date.now()): string =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Firmkit//Calendar//EN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(e.start)}`, `DTEND:${stamp(e.end)}`, `SUMMARY:${escaped(e.title)}`, ...(e.location ? [`LOCATION:${escaped(e.location)}`] : []), ...(e.notes ? [`DESCRIPTION:${escaped(e.notes)}`] : []), "TRANSP:OPAQUE", "END:VEVENT", "END:VCALENDAR", ""]
    .map(folded)
    .join("\r\n");

/** The same file with other times or words (simpleEvent's only): everything else in it stays */
export function changeIcs(text: string, c: Partial<NewEvent>, now = Date.now()): string {
  const set: Record<string, string | undefined> = {
    DTSTART: c.start === undefined ? undefined : `DTSTART:${stamp(c.start)}`,
    DTEND: c.end === undefined ? undefined : `DTEND:${stamp(c.end)}`,
    SUMMARY: c.title === undefined ? undefined : `SUMMARY:${escaped(c.title)}`,
    LOCATION: c.location === undefined ? undefined : `LOCATION:${escaped(c.location)}`,
    DESCRIPTION: c.notes === undefined ? undefined : `DESCRIPTION:${escaped(c.notes)}`,
    DTSTAMP: `DTSTAMP:${stamp(now)}`
  };
  const out: string[] = [];
  let inside = false;
  let depth = 0;
  for (const l of unfold(text)) {
    if (!l) continue;
    const x = lineOf(l);
    const v = x?.value.trim().toUpperCase();
    if (x?.name === "BEGIN" && v === "VEVENT") inside = true;
    else if (x?.name === "BEGIN" && inside) depth++;
    else if (x?.name === "END" && v === "VEVENT") {
      for (const s of Object.values(set)) if (s) out.push(s);
      inside = false;
    } else if (x?.name === "END" && inside) depth--;
    else if (inside && !depth && x && (set[x.name] || (x.name === "DURATION" && c.end !== undefined))) continue;
    out.push(l);
  }
  return out.map(folded).join("\r\n") + "\r\n";
}
