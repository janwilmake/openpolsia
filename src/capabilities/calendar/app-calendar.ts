// An app's door to the calendars of its company's people (the add-booking
// skill): POST https://firmkit.ai/_calendar from the app's own server code.
// It never leaves the platform: the app's outgoing requests go through
// AppGateway (apps.ts), which says which company's app and environment asks.
//
//   {"do":"busy","from":<ISO>,"to":<ISO>}    the times taken, and canBook
//   {"do":"book","key":<the app's own id of it>,"start","end","title",
//    "location","notes"}                     -> {"booking"}; taken: 409,
//    unless "overlap": true (one the app has confirmed already)
//   {"do":"move","booking","start","end"}    (title, location, notes too)
//   {"do":"cancel","booking"}
//   person: an email, when it isn't the owner's calendar
//
// - Never an appointment's details, also where the person shares them with
//   the company: an app's pages are public.
// - Booking, moving, cancelling: only where the person lets this company add
//   (calendar-share.ts "on"), only the live version (one an admin put live; a
//   preview gets test: true and nothing happens), and only what this same app
//   booked: booking is sealed for the company and the app.
// - Never in a company that only uses providers with a data processing
//   agreement: a visitor's name would go to a calendar that has none.
// - Nobody is mailed by it: the app sends its own invites.
import { readCapped } from "../../mcp/mcp-secret";
import { holdsCustomerData } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { bookingId, openBooking } from "./calendar-tools";
import { readCalendars, type CompanyCalendar } from "./calendar-share";
import { accountsOf, addAppointment, busyTimes, cancelAppointment, changeAppointment, mayRead, mayWrite, readGroup, timeOf, windowError, zoneOf, type Refusal } from "./calendars";

const BODY_MAX = 20_000;
const answer = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const STATUS: Record<Refusal["reason"], number> = { busy: 409, gone: 404, no: 400, reconnect: 503, away: 503 };
const text = (v: unknown) => (typeof v === "string" ? v : undefined);
const iso = (ms: number) => new Date(ms).toISOString();

/** AppGateway's answer. caller: the app that asks, by the gateway */
export async function appCalendar(request: Request, env: Env, caller: { companyId: string; app: string; env?: "production" | "preview" }): Promise<Response> {
  if (request.method !== "POST") return answer(405, { error: "POST only." });
  const raw = await readCapped(request, BODY_MAX);
  let b: Record<string, unknown> | null = null;
  try {
    b = "text" in raw ? JSON.parse(raw.text) : null;
  } catch {}
  if (!b || typeof b !== "object" || Array.isArray(b)) return answer(400, { error: "Send JSON: {\"do\":\"busy\",\"from\":...,\"to\":...}." });
  const people = (await readCalendars(env.DB, { companyId: caller.companyId })).filter((p) => p.level !== "hidden");
  const live = caller.env === "production";
  // (unreadable: as if it is on)
  const strict = await holdsCustomerData(env.DB, caller.companyId).catch(() => true);
  const mayAdd = (who: CompanyCalendar) => (strict ? answer(403, { error: "This company only uses providers with a data processing agreement, so its apps add nothing to a personal calendar.", reason: "off" }) : who.level !== "on" ? answer(403, { error: "This person only shares when they are free or busy with this company. They can turn on adding on their account page.", reason: "off" }) : null);

  if (b.do === "busy" || b.do === "book") {
    const asked = text(b.person)?.trim().toLowerCase();
    const who = asked ? people.find((p) => p.email.toLowerCase() === asked) : people.find((p) => p.owner) ?? (people.length === 1 ? people[0] : undefined);
    if (!who) return answer(404, { error: asked ? "Nobody with that email shares a calendar with this company." : "No calendar is connected and shared with this company.", reason: "none" });
    const rows = await accountsOf(env.DB, who.userId);
    const tz = zoneOf(rows);
    if (b.do === "busy") {
      const [from, to] = [timeOf(b.from, tz), timeOf(b.to, tz)];
      const wrong = from === null || to === null ? "from and to: times like 2027-01-05T09:00:00Z." : windowError(from, to);
      if (wrong) return answer(400, { error: wrong });
      if (!(await mayRead(env, caller.companyId))) return answer(429, { error: "Too many calendar reads today." });
      const g = await readGroup(env, rows, from!, to!);
      // (which account is the person's own business, not the app's)
      if (g.failed.length) {
        console.error("calendar not read for an app", caller.companyId, caller.app, g.failed.length);
        return answer(503, { error: g.failed.some((f) => f.again) ? "A calendar has to be connected again." : "A calendar can't be read just now.", reason: g.failed.some((f) => f.again) ? "reconnect" : "away" });
      }
      return answer(200, { timeZone: tz, canBook: !mayAdd(who), busy: busyTimes(g.items, from!, to!).map((x) => ({ start: iso(x.start), end: iso(x.end) })) });
    }
    const refusal = mayAdd(who);
    if (refusal) return refusal;
    const [start, end] = [timeOf(b.start, tz), timeOf(b.end, tz)];
    const [key, title] = [text(b.key), text(b.title)];
    if (start === null || end === null || !key || key.length > 200 || !title) return answer(400, { error: "book needs key, start, end and title." });
    if (!live) return answer(200, { test: true });
    if (!(await mayWrite(env, caller.companyId))) return answer(429, { error: "Too many calendar changes today." });
    const r = await addAppointment(env, who.userId, { start, end, title, location: text(b.location), notes: text(b.notes) }, { key: `${caller.companyId}:app:${caller.app}:${key}`, overlap: b.overlap === true });
    return "error" in r ? refused(r) : answer(200, { booking: await bookingId(env, caller.companyId, { ...r.where, u: who.userId }, caller.app), start: iso(r.start), end: iso(r.end) });
  }

  if (b.do === "move" || b.do === "cancel") {
    if (!live) return answer(200, { test: true });
    const at = await openBooking(env, caller.companyId, b.booking, caller.app);
    const who = at && people.find((p) => p.userId === at.u);
    if (!at || !who) return answer(404, { error: "No such booking of this app.", reason: "gone" });
    const refusal = mayAdd(who);
    if (refusal) return refusal;
    if (!(await mayWrite(env, caller.companyId))) return answer(429, { error: "Too many calendar changes today." });
    if (b.do === "cancel") {
      const r = await cancelAppointment(env, at.u, at);
      return "error" in r ? refused(r) : answer(200, { cancelled: true });
    }
    const tz = zoneOf(await accountsOf(env.DB, at.u));
    const [start, end] = [b.start === undefined ? undefined : timeOf(b.start, tz), b.end === undefined ? undefined : timeOf(b.end, tz)];
    if (start === null || end === null) return answer(400, { error: "start and end: times like 2027-01-05T09:00:00Z." });
    const r = await changeAppointment(env, at.u, at, { start, end, title: text(b.title), location: text(b.location), notes: text(b.notes) });
    return "error" in r ? refused(r) : answer(200, { booking: b.booking, start: iso(r.start), end: iso(r.end) });
  }
  return answer(400, { error: 'do: "busy", "book", "move" or "cancel".' });
}
const refused = (r: Refusal) => answer(STATUS[r.reason], { error: r.reason === "busy" ? "That time is taken." : r.reason === "reconnect" || r.reason === "away" ? "The calendar can't be used just now." : r.error, reason: r.reason });
