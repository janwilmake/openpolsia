// Google Calendar, with an OAuth client of its own (CALENDAR_GOOGLE_CLIENT_ID
// and _SECRET): its own Cloud project, so its verification by Google and
// YouTube's don't touch each other. Two permissions: the list of calendars,
// and their events (no narrower one can both read every calendar that is on
// and add an appointment). Nobody is ever mailed: sendUpdates none, and an
// appointment with guests isn't changed (calendars.ts).
import { b64url, sha256 } from "../../platform/encode";
import type { Env } from "../../platform/types";
import type { Answer } from "../social/social-http";
import { CalendarError, MOST_EVENTS, cut, nameOf, type Appointment, type CalendarApi, type OneCalendar } from "./calendar-kinds";
import { fromWall, validZone, type NewEvent } from "./ical";

const API = "https://www.googleapis.com/calendar/v3";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/calendar.calendarlist.readonly", "https://www.googleapis.com/auth/calendar.events"];

export const googleKeys = (env: Partial<Env>) => (env.CALENDAR_GOOGLE_CLIENT_ID && env.CALENDAR_GOOGLE_CLIENT_SECRET ? { id: env.CALENDAR_GOOGLE_CLIENT_ID, secret: env.CALENDAR_GOOGLE_CLIENT_SECRET } : null);

export async function googleAuthorize(env: Env, redirect: string, state: string, verifier: string): Promise<string> {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: googleKeys(env)!.id,
    redirect_uri: redirect,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    state,
    access_type: "offline",
    prompt: "consent select_account",
    code_challenge: b64url(await sha256(verifier)),
    code_challenge_method: "S256"
  })}`;
}

/** A request with the account's token (calendars.ts renews it) */
export type Send = (url: string, init?: { method?: string; json?: unknown; headers?: Record<string, string> }) => Promise<Answer>;

/** What an answer that isn't 2xx means */
export function refusal(who: string, r: Answer): CalendarError {
  if (r.status === 401) return new CalendarError("reconnect", `${who} wants them to sign in again.`);
  if (r.status === 404 || r.status === 410) return new CalendarError("gone", "It isn't in the calendar any more.");
  return new CalendarError("away", r.status === 429 || r.status === 403 ? `${who} refused the request just now.` : `${who} gave no answer just now.`);
}
const ok = (r: Answer) => r.status >= 200 && r.status < 300;
const enc = encodeURIComponent;

function appointment(x: any, tz: string, me: (a: any) => boolean): Appointment | null {
  const at = (v: any): number => {
    const d = typeof v?.date === "string" ? v.date.match(/^(\d{4})-(\d\d)-(\d\d)$/) : null;
    return d ? fromWall(Date.UTC(+d[1], +d[2] - 1, +d[3]), tz) : Date.parse(String(v?.dateTime ?? ""));
  };
  const [start, end] = [at(x?.start), at(x?.end)];
  if (typeof x?.id !== "string" || x.status === "cancelled" || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  const people: any[] = Array.isArray(x.attendees) ? x.attendees : [];
  return {
    id: x.id,
    start,
    end,
    allDay: !!x.start.date,
    title: cut(x.summary, 300),
    location: cut(x.location, 300),
    notes: cut(x.description, 2000),
    busy: x.transparency !== "transparent" && !["birthday", "workingLocation"].includes(x.eventType) && !people.some((a) => me(a) && a.responseStatus === "declined"),
    repeats: !!x.recurringEventId || !!x.recurrence,
    guests: !!x.attendeesOmitted || people.some((a) => !me(a) && !a?.resource) || (!!x.organizer && x.organizer.self === false && people.length > 0),
    hidden: x.visibility === "private" || x.visibility === "confidential",
    key: x.id
  };
}

export function googleApi(send: Send, zone: string): CalendarApi & { zone(): Promise<string | null> } {
  const get = async (path: string) => {
    const r = await send(API + path);
    if (!ok(r) || !r.json) throw refusal("Google", r);
    return r.json;
  };
  const me = (a: any) => a?.self === true;
  const body = (e: Partial<NewEvent>) => ({
    ...(e.title === undefined ? {} : { summary: e.title }),
    ...(e.location === undefined ? {} : { location: e.location }),
    ...(e.notes === undefined ? {} : { description: e.notes }),
    // (date null: one that was a whole day becomes one with a time)
    ...(e.start === undefined ? {} : { start: { dateTime: new Date(e.start).toISOString(), date: null } }),
    ...(e.end === undefined ? {} : { end: { dateTime: new Date(e.end).toISOString(), date: null } })
  });
  return {
    async zone() {
      const r = await get("/users/me/calendarList?maxResults=250&fields=items(primary,timeZone)");
      const tz = r.items?.find((x: any) => x?.primary)?.timeZone;
      return validZone(tz) ? tz : null;
    },
    async calendars() {
      const out: OneCalendar[] = [];
      let page = "";
      do {
        const r = await get(`/users/me/calendarList?maxResults=250&fields=nextPageToken,items(id,summary,summaryOverride,primary,accessRole,deleted)${page ? `&pageToken=${enc(page)}` : ""}`);
        for (const x of Array.isArray(r.items) ? r.items : []) {
          // (freeBusyReader: its appointments can't be listed)
          if (typeof x?.id !== "string" || x.deleted || !["owner", "writer", "reader"].includes(x.accessRole)) continue;
          const own = x.accessRole === "owner" && !x.id.endsWith("@group.v.calendar.google.com");
          out.push({ id: x.id, name: nameOf(x.summaryOverride || x.summary), on: own, main: !!x.primary, own, write: x.accessRole !== "reader" });
        }
        page = typeof r.nextPageToken === "string" ? r.nextPageToken : "";
      } while (page && out.length < 500);
      return out;
    },
    async events(calendar, from, until) {
      const out: Appointment[] = [];
      let page = "";
      for (;;) {
        const q = new URLSearchParams({
          singleEvents: "true",
          orderBy: "startTime",
          timeMin: new Date(from).toISOString(),
          timeMax: new Date(until).toISOString(),
          maxResults: "2500",
          fields: "timeZone,nextPageToken,items(id,status,summary,location,description,start,end,transparency,visibility,eventType,recurringEventId,attendees(self,responseStatus,resource),attendeesOmitted,organizer(self))",
          ...(page ? { pageToken: page } : {})
        });
        const r = await get(`/calendars/${enc(calendar)}/events?${q}`);
        const tz = validZone(r.timeZone) ? r.timeZone : zone;
        for (const x of Array.isArray(r.items) ? r.items : []) {
          const a = appointment(x, tz, me);
          if (a) out.push(a);
        }
        page = typeof r.nextPageToken === "string" ? r.nextPageToken : "";
        if (!page) return out;
        if (out.length >= MOST_EVENTS) throw new CalendarError("away", "There are too many appointments in this time: ask for a shorter one.");
      }
    },
    async event(calendar, id) {
      const a = appointment(await get(`/calendars/${enc(calendar)}/events/${enc(id)}`), zone, me);
      if (!a) throw new CalendarError("gone", "It isn't in the calendar any more.");
      return a;
    },
    async add(calendar, key, e) {
      // Our own id (hex is within Google's base32hex): the same one twice is refused
      const r = await send(`${API}/calendars/${enc(calendar)}/events?sendUpdates=none`, { method: "POST", json: { id: key, ...body(e) } });
      if (r.status === 409) {
        // There already, or it was and is cancelled: then back, as asked now
        const old = await send(`${API}/calendars/${enc(calendar)}/events/${key}`);
        if (!ok(old)) throw refusal("Google", old);
        if (old.json?.status !== "cancelled") return { id: key, there: true };
        const back = await send(`${API}/calendars/${enc(calendar)}/events/${key}?sendUpdates=none`, { method: "PATCH", json: { status: "confirmed", ...body(e) } });
        if (!ok(back)) throw refusal("Google", back);
        return { id: key, there: false };
      }
      if (!ok(r)) throw refusal("Google", r);
      return { id: key, there: false };
    },
    async change(calendar, id, c) {
      const r = await send(`${API}/calendars/${enc(calendar)}/events/${enc(id)}?sendUpdates=none`, { method: "PATCH", json: body(c) });
      if (!ok(r)) throw refusal("Google", r);
    },
    async remove(calendar, id) {
      const r = await send(`${API}/calendars/${enc(calendar)}/events/${enc(id)}?sendUpdates=none`, { method: "DELETE" });
      if (!ok(r) && r.status !== 404 && r.status !== 410) throw refusal("Google", r);
    }
  };
}
