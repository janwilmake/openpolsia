// Microsoft's calendars (Outlook.com, Microsoft 365) through Graph, with an
// app of its own (CALENDAR_MICROSOFT_CLIENT_ID and _SECRET), apart from the
// sign-in's: a token kept here opens calendars and nothing else. One
// permission, Calendars.ReadWrite; User.Read says whose account it is. At
// most work accounts an admin has to allow it (Microsoft's own default),
// verified publisher or not. Graph mails guests by itself when an
// appointment with guests changes: those are never changed (calendars.ts).
import { b64url, sha256 } from "../../platform/encode";
import type { Env } from "../../platform/types";
import type { Answer } from "../social/social-http";
import { CalendarError, MOST_EVENTS, cut, nameOf, type Appointment, type CalendarApi } from "./calendar-kinds";
import { refusal, type Send } from "./google";
import { fromWall, type NewEvent } from "./ical";

const API = "https://graph.microsoft.com/v1.0";
const LOGIN = "https://login.microsoftonline.com/common/oauth2/v2.0";
export const MICROSOFT_TOKEN = `${LOGIN}/token`;
export const MICROSOFT_SCOPES = ["offline_access", "User.Read", "Calendars.ReadWrite"];

export const microsoftKeys = (env: Partial<Env>) =>
  env.CALENDAR_MICROSOFT_CLIENT_ID && env.CALENDAR_MICROSOFT_CLIENT_SECRET ? { id: env.CALENDAR_MICROSOFT_CLIENT_ID, secret: env.CALENDAR_MICROSOFT_CLIENT_SECRET } : null;

export async function microsoftAuthorize(env: Env, redirect: string, state: string, verifier: string): Promise<string> {
  return `${LOGIN}/authorize?${new URLSearchParams({
    client_id: microsoftKeys(env)!.id,
    redirect_uri: redirect,
    response_type: "code",
    response_mode: "query",
    scope: MICROSOFT_SCOPES.join(" "),
    state,
    prompt: "select_account",
    code_challenge: b64url(await sha256(verifier)),
    code_challenge_method: "S256"
  })}`;
}

const ok = (r: Answer) => r.status >= 200 && r.status < 300;
const enc = encodeURIComponent;
const PREFER = { Prefer: 'outlook.timezone="UTC", IdType="ImmutableId", outlook.body-content-type="text"' };
const FIELDS = "id,subject,start,end,isAllDay,showAs,isCancelled,responseStatus,location,bodyPreview,sensitivity,type,attendees,isOrganizer,transactionId";

/** Who signed in: its id there, and its address */
export async function microsoftMe(send: Send): Promise<{ id: string; email: string } | null> {
  const r = await send(`${API}/me?$select=id,mail,userPrincipalName`);
  const id = r.json?.id;
  if (!ok(r) || typeof id !== "string" || !id) return null;
  return { id, email: nameOf(r.json.mail || r.json.userPrincipalName) };
}

export function microsoftApi(send: Send, zone: string, email: string): CalendarApi {
  const get = async (url: string) => {
    const r = await send(url, { headers: PREFER });
    if (!ok(r) || !r.json) throw refusal("Microsoft", r);
    return r.json;
  };
  const mine = (address: unknown) => String(address ?? "").toLowerCase() === email.toLowerCase();
  const utc = (v: any) => Date.parse(`${String(v?.dateTime ?? "").replace(/Z$/, "")}Z`);
  const appointment = (x: any): Appointment | null => {
    let [start, end] = [utc(x?.start), utc(x?.end)];
    if (typeof x?.id !== "string" || x.isCancelled || !Number.isFinite(start) || !Number.isFinite(end)) return null;
    // A whole day has no time of its own: the day where they are
    if (x.isAllDay) [start, end] = [fromWall(start, zone), fromWall(end, zone)];
    const people: any[] = Array.isArray(x.attendees) ? x.attendees : [];
    return {
      id: x.id,
      start,
      end,
      allDay: !!x.isAllDay,
      title: cut(x.subject, 300),
      location: cut(x.location?.displayName, 300),
      notes: cut(x.bodyPreview, 2000),
      busy: !["free", "workingElsewhere"].includes(x.showAs) && x.responseStatus?.response !== "declined",
      repeats: !!x.type && x.type !== "singleInstance",
      guests: people.some((a) => !mine(a?.emailAddress?.address)) || (x.isOrganizer === false && people.length > 0),
      hidden: x.sensitivity === "private" || x.sensitivity === "confidential" || x.sensitivity === "personal",
      key: typeof x.transactionId === "string" ? x.transactionId : undefined
    };
  };
  const time = (ms: number) => ({ dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: "UTC" });
  const body = (e: Partial<NewEvent>) => ({
    ...(e.title === undefined ? {} : { subject: e.title }),
    ...(e.location === undefined ? {} : { location: { displayName: e.location } }),
    ...(e.notes === undefined ? {} : { body: { contentType: "text", content: e.notes } }),
    ...(e.start === undefined ? {} : { start: time(e.start), isAllDay: false }),
    ...(e.end === undefined ? {} : { end: time(e.end) })
  });
  // (ids are immutable ones here: an appointment keeps its id when it moves to another calendar)
  const one = (id: string) => `${API}/me/events/${enc(id)}`;
  /** The next page is an address of Graph's own, or none */
  const next = (r: any): string => (typeof r["@odata.nextLink"] === "string" && r["@odata.nextLink"].startsWith(`${API}/`) ? r["@odata.nextLink"] : "");
  return {
    async zone() {
      return null;
    },
    async calendars() {
      const out = [];
      for (let url = `${API}/me/calendars?$top=100&$select=id,name,isDefaultCalendar,canEdit,owner`; url && out.length < 500; ) {
        const r = await get(url);
        for (const x of Array.isArray(r.value) ? r.value : []) {
          if (typeof x?.id !== "string") continue;
          const own = !!x.isDefaultCalendar || (!!x.canEdit && (!x.owner?.address || mine(x.owner.address)));
          out.push({ id: x.id, name: nameOf(x.name), on: own, main: !!x.isDefaultCalendar, own, write: !!x.canEdit });
        }
        url = next(r);
      }
      return out;
    },
    async events(calendar, from, until) {
      const out: Appointment[] = [];
      // A whole day is kept as that date in UTC: a day wider, then cut to the window
      const q = new URLSearchParams({ startDateTime: new Date(from - 86_400_000).toISOString(), endDateTime: new Date(until + 86_400_000).toISOString(), $select: FIELDS, $top: "500" });
      for (let url = `${API}/me/calendars/${enc(calendar)}/calendarView?${q}`; url; ) {
        const r = await get(url);
        for (const x of Array.isArray(r.value) ? r.value : []) {
          const a = appointment(x);
          if (a && a.start < until && Math.max(a.end, a.start + 1) > from) out.push(a);
        }
        url = next(r);
        if (url && out.length >= MOST_EVENTS) throw new CalendarError("away", "There are too many appointments in this time: ask for a shorter one.");
      }
      return out.sort((a, b) => a.start - b.start);
    },
    async event(_calendar, id) {
      const a = appointment(await get(`${one(id)}?$select=${FIELDS}`));
      if (!a) throw new CalendarError("gone", "It isn't in the calendar any more.");
      return a;
    },
    async add(calendar, key, e) {
      const r = await send(`${API}/me/calendars/${enc(calendar)}/events`, { method: "POST", headers: PREFER, json: { ...body(e), transactionId: key } });
      if (!ok(r) || typeof r.json?.id !== "string") throw refusal("Microsoft", r);
      // (the same transactionId again answers with the one it made then)
      const is = appointment(r.json);
      return { id: r.json.id, there: !!is && (is.start !== e.start || is.end !== e.end) };
    },
    async change(_calendar, id, c) {
      const r = await send(one(id), { method: "PATCH", headers: PREFER, json: body(c) });
      if (!ok(r)) throw refusal("Microsoft", r);
    },
    async remove(_calendar, id) {
      const r = await send(one(id), { method: "DELETE", headers: PREFER });
      if (!ok(r) && r.status !== 404 && r.status !== 410) throw refusal("Microsoft", r);
    }
  };
}
