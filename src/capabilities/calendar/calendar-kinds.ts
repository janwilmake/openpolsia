// What a calendar of any kind is here (google.ts, microsoft.ts, caldav.ts
// make it; calendars.ts uses it), and the errors they give.
import type { NewEvent } from "./ical";

export const CALENDAR_PROVIDERS = ["google", "microsoft", "caldav"] as const;
export type CalendarProvider = (typeof CALENDAR_PROVIDERS)[number];
export const isCalendarProvider = (v: unknown): v is CalendarProvider => (CALENDAR_PROVIDERS as readonly unknown[]).includes(v);

/** One calendar of an account. on: it is in the person's one grouped
 *  calendar (their switch, the same for every company). */
export interface OneCalendar {
  id: string;
  name: string;
  on: boolean;
  /** The account's main one: new appointments go in it unless they pick another */
  main: boolean;
  /** Made by them: not a birthday, holiday, subscribed or other person's calendar */
  own: boolean;
  /** Appointments can be added */
  write: boolean;
  /** Not in the account's list any more: kept for its switch, should it come back */
  lost?: true;
}

export interface Appointment {
  /** The calendar's own id of it (a repeating one: of this time) */
  id: string;
  start: number;
  end: number;
  allDay: boolean;
  title: string;
  location: string;
  notes: string;
  /** It takes the time: not "free", cancelled or declined */
  busy: boolean;
  repeats: boolean;
  /** Others are invited, or invited them: a change here would mail them */
  guests: boolean;
  /** Marked private there */
  hidden: boolean;
  /** The key it was added with (add), when we did */
  key?: string;
}

/** reconnect: the sign-in doesn't work any more. gone: that calendar or
 *  appointment isn't there. away: no answer, or one we can't use. */
export class CalendarError extends Error {
  constructor(
    readonly kind: "reconnect" | "gone" | "away",
    message: string
  ) {
    super(message);
  }
}

/** An account's calendars, with its sign-in */
export interface CalendarApi {
  /** The person's time zone as the calendar has it, after calendars(). Null: it doesn't say */
  zone(): Promise<string | null>;
  calendars(): Promise<OneCalendar[]>;
  /** Every appointment in the window. Throws when it can't read all of it:
   *  half an answer would say "free" when they aren't. */
  events(calendar: string, from: number, until: number): Promise<Appointment[]>;
  event(calendar: string, id: string): Promise<Appointment>;
  /** key: 32 hex characters; the same key twice makes one appointment.
   *  there: it was in there already, maybe changed since */
  add(calendar: string, key: string, e: NewEvent): Promise<{ id: string; there: boolean }>;
  /** Only one without guests: nobody is mailed */
  change(calendar: string, id: string, c: Partial<NewEvent>): Promise<void>;
  /** Gone already: fine */
  remove(calendar: string, id: string): Promise<void>;
}

/** Calendars read per account at most, and appointments per calendar and window */
export const MOST_CALENDARS = 60;
export const MOST_EVENTS = 5000;

export const cut = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;
export const nameOf = (v: unknown): string => cut(v, 200).replace(CONTROL, " ").trim().slice(0, 100) || "Calendar";
