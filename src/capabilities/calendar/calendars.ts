// People's own calendars. An account (Google, Microsoft, or a CalDAV one:
// Apple, Fastmail, others) belongs to a user, never to a company. In it, each
// calendar is on or off: that switch is the person's, the same everywhere. All
// that are on, of all their accounts, are one calendar here (group): what a
// company gets of it is one choice per company (calendar-share.ts).
//
// - Nothing of an appointment is kept: each read asks the calendar. Kept are
//   the sign-in (sealed), the calendars' names and the switches.
// - Free means read: when one calendar that is on can't be read, the answer is
//   an error, never "free".
// - New appointments go in one calendar, the person's pick (write_to), else
//   the main one of the first account. One at a time per person, free first.
// - Nobody is ever mailed. An appointment with guests isn't changed here, and
//   at a CalDAV server not one that repeats (its file is the whole series).
import { reserveDailyLimit, lockFor } from "../../platform/caps";
import { sha256Hex } from "../../platform/encode";
import { open, seal } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { call, form, tokensOf } from "../social/social-http";
import { caldavApi, caldavHome } from "./caldav";
import { CALENDAR_PROVIDERS, CalendarError, MOST_CALENDARS, type Appointment, type CalendarApi, type CalendarProvider, type OneCalendar } from "./calendar-kinds";
import { GOOGLE_REVOKE, GOOGLE_TOKEN, googleApi, googleKeys, type Send } from "./google";
import { fromWall, validZone, type NewEvent } from "./ical";
import { MICROSOFT_TOKEN, microsoftApi, microsoftKeys } from "./microsoft";

const DAY = 86_400_000;
export const MOST_ACCOUNTS = 10;
/** The longest time one read covers, and one appointment lasts */
export const MOST_DAYS = 62;
const MOST_EVENT_DAYS = 14;
/** A day, per person (their AIs) and per app and environment: reads (each
 *  asks every calendar) and changes. Nobody uses up another's. */
const READS_PER_DAY = 5000;
const WRITES_PER_DAY = 200;
/** An account whose sign-in was refused is tried again after this */
const AGAIN_MS = 3_600_000;
const AT_ONCE = 4;
/** One at a time per person: the lock, and when a change stops waiting for
 *  slow calendars (before the lock ends, or two could find one time free) */
const LOCK_MS = 120_000;
const LATEST_MS = 75_000;

/** What is sealed: an OAuth sign-in, or a CalDAV name and app password */
export type OAuthSecret = { access: string; refresh: string; expiresAt: number };
export type Secret = OAuthSecret | { user: string; password: string };
interface Row {
  id: string;
  user_id: string;
  provider: CalendarProvider;
  /** Its id there (Google: the main calendar's, an address) */
  account: string;
  /** What the person sees: "Google (name@example.com)" */
  label: string;
  /** CalDAV: where its calendars are */
  home: string | null;
  tz: string;
  secret_enc: string;
  calendars: string;
  write_to: string | null;
  last_error: string | null;
  connected_at: string;
  listed_at: number;
  updated_at: number;
}
/** calendars: the ones there now; kept: the column as it is, also the lost ones */
export type CalendarAccount = Omit<Row, "calendars"> & { calendars: OneCalendar[]; kept: string };
const listOf = (kept: string) => (JSON.parse(kept) as OneCalendar[]).filter((c) => !c.lost);
/** An appointment with where it is */
export type Placed = Appointment & { account: string; calendar: string; calendarName: string };

/** The kinds this person may connect now */
export function openKinds(env: Partial<Env> | undefined, userId: string): CalendarProvider[] {
  const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim());
  const every = list(env?.CALENDAR_TEST_USERS).includes(userId);
  const ready: Record<CalendarProvider, boolean> = { google: !!env && !!googleKeys(env), microsoft: !!env && !!microsoftKeys(env), caldav: true };
  return CALENDAR_PROVIDERS.filter((p) => ready[p] && (every || list(env?.CALENDARS_OPEN).includes(p)));
}

/** Their accounts, the first connected first. Throws when D1 does. */
export async function accountsOf(db: D1Database, userId: string): Promise<CalendarAccount[]> {
  const { results } = await db.prepare(`SELECT * FROM calendar_account WHERE user_id = ? ORDER BY connected_at, id`).bind(userId).all<Row>();
  return (results || []).map((r) => ({ ...r, calendars: listOf(r.calendars), kept: r.calendars }));
}

// ---------- One account: its sign-in and its calendars ----------

const scopeOf = (userId: string) => `user:${userId}`;
const nameFor = (accountId: string) => `calendar:${accountId}`;
const sealed = (env: Env, row: Pick<Row, "user_id" | "id">, s: Secret) => seal(env.BETTER_AUTH_SECRET, scopeOf(row.user_id), nameFor(row.id), JSON.stringify(s));
async function secretOf(env: Env, row: Pick<Row, "user_id" | "id" | "secret_enc">): Promise<Secret> {
  const text = await open(env.BETTER_AUTH_SECRET, scopeOf(row.user_id), nameFor(row.id), row.secret_enc);
  if (!text) throw new CalendarError("reconnect", "The sign-in can't be read any more.");
  return JSON.parse(text);
}

/** A new access token */
async function renew(env: Env, provider: CalendarProvider, refresh: string): Promise<OAuthSecret> {
  const keys = provider === "google" ? googleKeys(env) : microsoftKeys(env);
  if (!keys) throw new CalendarError("away", "This kind of calendar is closed just now.");
  const r = await call(provider === "google" ? GOOGLE_TOKEN : MICROSOFT_TOKEN, { method: "POST", ...form({ grant_type: "refresh_token", refresh_token: refresh, client_id: keys.id, client_secret: keys.secret }) });
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (t) return { access: t.access, refresh: t.refresh ?? refresh, expiresAt: t.expiresAt ?? Date.now() + 3_000_000 };
  // (invalid_client is ours to fix, not theirs)
  if (["invalid_grant", "interaction_required", "consent_required"].includes(r.json?.error)) throw new CalendarError("reconnect", "The sign-in stopped working.");
  throw new CalendarError("away", "No answer about the sign-in just now.");
}

/** Requests with an OAuth sign-in, renewed when it ends. keep: a renewed one */
export function sender(env: Env, provider: CalendarProvider, secret: OAuthSecret, keep: (s: Secret) => Promise<void>): Send {
  let now = secret;
  let renewing: Promise<void> | null = null;
  const fresh = (old: string) =>
    (renewing ??= (async () => {
      if (now.access !== old) return;
      now = await renew(env, provider, now.refresh);
      await keep(now);
    })().finally(() => (renewing = null)));
  return async (url, init = {}) => {
    const go = () =>
      call(url, {
        method: init.method ?? "GET",
        headers: { Accept: "application/json", ...init.headers, Authorization: `Bearer ${now.access}`, ...(init.json === undefined ? {} : { "Content-Type": "application/json" }) },
        body: init.json === undefined ? undefined : JSON.stringify(init.json)
      });
    if (now.expiresAt < Date.now() + 60_000) await fresh(now.access);
    const used = now.access;
    const r = await go();
    if (r.status !== 401) return r;
    await fresh(used);
    return go();
  };
}

async function apiOf(env: Env, row: CalendarAccount): Promise<CalendarApi> {
  const s = await secretOf(env, row);
  if ("password" in s) return caldavApi(row.home!, s, row.tz);
  const send = sender(env, row.provider, s, async (next) => {
    const enc = await sealed(env, row, next);
    // (not over a sign-in made meanwhile)
    await env.DB.prepare(`UPDATE calendar_account SET secret_enc = ? WHERE id = ? AND secret_enc = ?`).bind(enc, row.id, row.secret_enc).run();
    row.secret_enc = enc;
  });
  return row.provider === "google" ? googleApi(send, row.tz) : microsoftApi(send, row.tz, row.label.match(/\((.*)\)$/)?.[1] ?? "");
}

/** Something asked of an account: a refused sign-in is marked on it, and the
 *  mark goes when it works again */
async function using<T>(env: Env, row: CalendarAccount, work: (api: CalendarApi) => Promise<T>): Promise<T> {
  if (row.last_error === "reconnect" && row.updated_at > Date.now() - AGAIN_MS) throw new CalendarError("reconnect", "The sign-in stopped working.");
  const mark = (e: string | null) => env.DB.prepare(`UPDATE calendar_account SET last_error = ?, updated_at = ? WHERE id = ? AND secret_enc = ?`).bind(e, Date.now(), row.id, row.secret_enc).run();
  try {
    const out = await work(await apiOf(env, row));
    if (row.last_error) await mark(null);
    return out;
  } catch (e) {
    if (e instanceof CalendarError && e.kind === "reconnect") await mark("reconnect");
    throw e;
  }
}

/** The calendars there now, each with the switch it had. One that isn't in
 *  the list: when it is on it stays until reading it says it is gone (one bad
 *  list would make them free); off, or gone: only its switch is kept. */
function merged(kept: string | undefined, now: OneCalendar[], gone?: string): OneCalendar[] {
  const old: OneCalendar[] = kept ? JSON.parse(kept) : [];
  const first = (c: OneCalendar) => (c.main ? 0 : c.own ? 1 : 2);
  const there = [...now].sort((a, b) => first(a) - first(b)).slice(0, MOST_CALENDARS).map((c) => ({ ...c, on: old.find((o) => o.id === c.id)?.on ?? c.on }));
  const missing = old.filter((o) => !there.some((c) => c.id === o.id)).map((o) => (o.on && !o.lost && o.id !== gone ? o : { ...o, lost: true as const }));
  return [...there, ...missing.filter((o) => !o.lost), ...missing.filter((o) => o.lost).slice(-MOST_CALENDARS)];
}
/** Read the list of calendars again. The switches are read and written in
 *  between: once more when one changed meanwhile. */
async function relist(env: Env, row: CalendarAccount, gone?: string): Promise<void> {
  const now = await using(env, row, (api) => api.calendars());
  if (!now.length) throw new CalendarError("away", "The calendar gave an empty list.");
  for (let i = 0; i < 3; i++) {
    const r = await env.DB.prepare(`SELECT calendars FROM calendar_account WHERE id = ?`).bind(row.id).first<{ calendars: string }>();
    if (!r) return;
    const next = JSON.stringify(merged(r.calendars, now, gone));
    const done = await env.DB.prepare(`UPDATE calendar_account SET calendars = ?, listed_at = ? WHERE id = ? AND calendars = ?`).bind(next, Date.now(), row.id, r.calendars).run();
    if (!Number(done.meta?.changes)) continue;
    [row.kept, row.calendars] = [next, listOf(next)];
    return;
  }
}

/** Connect: what signed in, checked by reading its calendars. The same
 *  account again: its sign-in renewed, the switches kept. */
export async function connectAccount(env: Env, userId: string, a: { provider: CalendarProvider; account: string; label: string; home?: string; tz: string; secret: Secret; calendars: OneCalendar[] }): Promise<{ id: string; again: boolean } | { error: string }> {
  if (!a.calendars.length) return { error: "There are no calendars in that account." };
  const old = (await accountsOf(env.DB, userId)).find((r) => r.provider === a.provider && r.account === a.account);
  const id = old?.id ?? crypto.randomUUID();
  const now = Date.now();
  const enc = await sealed(env, { user_id: userId, id }, a.secret);
  const list = JSON.stringify(merged(old?.kept, a.calendars));
  // (the most, in the statement: of two at once, one is too many)
  const r = await env.DB.prepare(
    `INSERT INTO calendar_account (id, user_id, provider, account, label, home, tz, secret_enc, calendars, connected_at, listed_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11 WHERE ?13 = 1 OR (SELECT COUNT(*) FROM calendar_account WHERE user_id = ?2) < ?12
     ON CONFLICT(user_id, provider, account) DO UPDATE SET label = excluded.label, home = excluded.home, secret_enc = excluded.secret_enc, calendars = excluded.calendars, last_error = NULL, listed_at = excluded.listed_at, updated_at = excluded.updated_at
      WHERE calendar_account.id = excluded.id`
  )
    .bind(id, userId, a.provider, a.account, a.label, a.home ?? null, a.tz, enc, list, new Date(now).toISOString(), now, MOST_ACCOUNTS, old ? 1 : 0)
    .run();
  if (!Number(r.meta?.changes)) return { error: `It wasn't connected: try again. (At most ${MOST_ACCOUNTS} accounts.)` };
  return { id, again: !!old };
}

/** Where a person ends our access at the provider itself, when we can't */
export const ACCESS_PAGE: Partial<Record<CalendarProvider, string>> = { microsoft: "https://account.live.com/consent/Manage" };

/** Gone here, and at Google too. What the person may still do: a line, or null */
export async function disconnectAccount(env: Env, userId: string, id: string): Promise<{ label: string; still: string | null } | null> {
  const row = (await accountsOf(env.DB, userId)).find((r) => r.id === id);
  if (!row) return null;
  const secret = await secretOf(env, row).catch(() => null);
  await env.DB.prepare(`DELETE FROM calendar_account WHERE id = ? AND user_id = ?`).bind(id, userId).run();
  await endAccess(env, [{ provider: row.provider, account: row.account, secret }]);
  const still = row.provider === "microsoft" ? `Firmkit forgot the sign-in. To take our access away at Microsoft too: ${ACCESS_PAGE.microsoft}` : row.provider === "caldav" ? `Firmkit forgot the app password. Delete it in your ${row.label.replace(/ \(.*$/, "")} account too.` : null;
  return { label: row.label, still };
}
/** Google: one grant per account and app, so only when no other user of ours has it. Never throws. */
async function endAccess(env: Env, gone: { provider: CalendarProvider; account: string; secret: Secret | null }[]): Promise<void> {
  for (const g of gone) {
    if (g.provider !== "google" || !g.secret || !("refresh" in g.secret)) continue;
    const other = await env.DB.prepare(`SELECT 1 FROM calendar_account WHERE provider = 'google' AND account = ? LIMIT 1`).bind(g.account).first().catch(() => true);
    if (!other) await call(GOOGLE_REVOKE, { method: "POST", ...form({ token: g.secret.refresh }) });
  }
}
/** The user's account is being deleted (account.ts): their sign-ins ended and their rows gone */
export async function forgetCalendars(env: Env, userId: string): Promise<void> {
  const rows = await accountsOf(env.DB, userId);
  const gone = await Promise.all(rows.map(async (r) => ({ provider: r.provider, account: r.account, secret: await secretOf(env, r).catch(() => null) })));
  await env.DB.batch([env.DB.prepare(`DELETE FROM calendar_account WHERE user_id = ?`).bind(userId), env.DB.prepare(`DELETE FROM calendar_share WHERE user_id = ?`).bind(userId)]);
  await endAccess(env, gone);
}

/** CalDAV: is the sign-in right, and which calendars are there */
export async function tryCaldav(server: URL, user: string, password: string, tz: string): Promise<{ home: string; calendars: OneCalendar[]; tz: string }> {
  const home = await caldavHome(server, { user, password });
  const api = caldavApi(home, { user, password }, tz);
  const calendars = await api.calendars();
  return { home, calendars, tz: (await api.zone()) ?? tz };
}

// ---------- The switches ----------

/** One calendar on or off, or the one new appointments go in (on then too). Null: not theirs */
export async function setCalendar(env: Env, userId: string, accountId: string, calendarId: string, what: "on" | "off" | "write"): Promise<{ name: string } | { error: string } | null> {
  for (let i = 0; i < 3; i++) {
    const row = (await accountsOf(env.DB, userId)).find((r) => r.id === accountId);
    const cal = row?.calendars.find((c) => c.id === calendarId);
    if (!row || !cal) return null;
    if (what === "write" && !cal.write) return { error: `Nothing can be added to "${cal.name}".` };
    const list = JSON.stringify((JSON.parse(row.kept) as OneCalendar[]).map((c) => (c.id === calendarId ? { ...c, on: what !== "off" } : c)));
    const r = await env.DB.prepare(`UPDATE calendar_account SET calendars = ?1, write_to = CASE WHEN ?2 = 'write' THEN ?3 WHEN ?2 = 'off' AND write_to = ?3 THEN NULL ELSE write_to END, updated_at = ?4 WHERE id = ?5 AND calendars = ?6`)
      .bind(list, what, calendarId, Date.now(), accountId, row.kept)
      .run();
    if (!Number(r.meta?.changes)) continue;
    if (what === "write") await env.DB.prepare(`UPDATE calendar_account SET write_to = NULL WHERE user_id = ? AND id != ?`).bind(userId, accountId).run();
    return { name: cal.name };
  }
  return { error: "It changed at the same time: try again." };
}

/** The time zone their times are in, of all their accounts */
export async function setZone(env: Env, userId: string, tz: string): Promise<boolean> {
  if (!validZone(tz)) return false;
  await env.DB.prepare(`UPDATE calendar_account SET tz = ? WHERE user_id = ?`).bind(tz, userId).run();
  return true;
}

/** Where a new appointment goes */
export function writeTarget(rows: CalendarAccount[]): { row: CalendarAccount; calendar: OneCalendar } | null {
  const can = rows.flatMap((row) => row.calendars.filter((c) => c.on && c.write).map((calendar) => ({ row, calendar })));
  return can.find((x) => x.row.write_to === x.calendar.id) ?? can.find((x) => x.calendar.main) ?? can.find((x) => x.calendar.own) ?? can[0] ?? null;
}

// ---------- The grouped calendar ----------

export interface Group {
  items: Placed[];
  /** Accounts that couldn't be read: their labels, and whether to connect again */
  failed: { label: string; again: boolean }[];
  tz: string;
}

/** Everything in the calendars that are on. failed isn't empty: not all of it. */
export async function readGroup(env: Env, rows: CalendarAccount[], from: number, until: number): Promise<Group> {
  const failed = new Map<string, boolean>();
  const miss = (row: CalendarAccount, e: unknown) => {
    if (!(e instanceof CalendarError)) console.error("calendar not read", row.provider, String((e as Error)?.message ?? e).slice(0, 120));
    failed.set(row.label, e instanceof CalendarError && e.kind === "reconnect");
  };
  // A calendar made since: once a day
  await Promise.all(rows.filter((r) => r.listed_at < Date.now() - DAY).map((r) => relist(env, r).catch((e) => miss(r, e))));
  const todo = rows.flatMap((row) => (failed.has(row.label) ? [] : row.calendars.filter((c) => c.on).map((c) => ({ row, c }))));
  const items: Placed[] = [];
  const read = async ({ row, c }: (typeof todo)[number]) => {
    try {
      const got = await using(env, row, (api) => api.events(c.id, from, until));
      for (const a of got) items.push({ ...a, account: row.id, calendar: c.id, calendarName: c.name });
    } catch (e) {
      // Deleted there: then it isn't in the list any more either
      if (e instanceof CalendarError && e.kind === "gone") {
        await relist(env, row, c.id).catch(() => {});
        if (!row.calendars.some((x) => x.id === c.id)) return;
      }
      miss(row, e);
    }
  };
  const queue = todo[Symbol.iterator]();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (const x of queue) await read(x); }));
  return { items: items.sort((a, b) => a.start - b.start || a.end - b.end), failed: [...failed].map(([label, again]) => ({ label, again })), tz: zoneOf(rows) };
}
export const zoneOf = (rows: CalendarAccount[]): string => (writeTarget(rows)?.row ?? rows[0])?.tz ?? "UTC";

/** The times taken, joined where they touch, within the window */
export function busyTimes(items: Pick<Appointment, "start" | "end" | "busy">[], from: number, until: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const a of items.filter((x) => x.busy && x.end > from && x.start < until && x.end > x.start).sort((x, y) => x.start - y.start)) {
    const last = out[out.length - 1];
    const [start, end] = [Math.max(a.start, from), Math.min(a.end, until)];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

export const failedText = (failed: Group["failed"]): string =>
  failed.some((f) => f.again)
    ? `${failed.filter((f) => f.again).map((f) => f.label).join(", ")} has to be connected again: its sign-in stopped working.`
    : `${failed.map((f) => f.label).join(", ")} can't be read just now. Try again in a minute.`;

/** A time as somebody writes it: with an offset or Z, or the clock where they are. Null: not a time */
export function timeOf(v: unknown, tz: string): number | null {
  const m = typeof v === "string" ? v.trim().match(/^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(:\d\d)?(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?)?$/i) : null;
  if (!m) return null;
  const wall = Date.parse(`${m[1]}T${m[2] ?? "00:00"}${m[3] ?? ":00"}Z`);
  // (30 February: Date.parse gives another day, or none)
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== m[1]) return null;
  if (!m[4]) return fromWall(wall, tz);
  const at = Date.parse(`${m[1]}T${m[2]}${m[3] ?? ":00"}${m[4].length === 5 ? `${m[4].slice(0, 3)}:${m[4].slice(3)}` : m[4].toUpperCase()}`);
  return Number.isFinite(at) ? at : null;
}
export const windowError = (from: number, until: number): string | null =>
  until <= from ? "The end has to be after the start." : until - from > MOST_DAYS * DAY ? `At most ${MOST_DAYS} days at once.` : null;

// ---------- Adding, moving, cancelling ----------

/** Where an appointment is: account, calendar, its id there */
export interface Where {
  a: string;
  c: string;
  e: string;
}
export type Booked = { where: Where; calendarName: string; start: number; end: number; already?: true };
export type Refusal = { error: string; reason: "busy" | "reconnect" | "away" | "gone" | "no" };
const no = (error: string, reason: Refusal["reason"] = "no"): Refusal => ({ error, reason });
const asRefusal = (e: unknown): Refusal => {
  if (e instanceof CalendarError) return no(e.kind === "reconnect" ? "That calendar has to be connected again: its sign-in stopped working." : e.message, e.kind);
  console.error("calendar not changed", String((e as Error)?.message ?? e).slice(0, 160));
  return no("The calendar didn't answer. Look whether it is in there before trying again.", "away");
};

/** who: a user's id, or an app's company, name and environment */
export const mayRead = (env: Env, who: string) => reserveDailyLimit(env.DB, `calendar_reads:${who}`, READS_PER_DAY);
export const mayWrite = (env: Env, who: string) => reserveDailyLimit(env.DB, `calendar_writes:${who}`, WRITES_PER_DAY);

function eventError(e: { start: number; end: number; title?: string; location?: string; notes?: string }): string | null {
  if (!(e.end > e.start)) return "The end has to be after the start.";
  if (e.end - e.start > MOST_EVENT_DAYS * DAY) return `An appointment can last ${MOST_EVENT_DAYS} days at most.`;
  if (e.title !== undefined && (!e.title.trim() || e.title.length > 300)) return "Give it a title of at most 300 characters.";
  if ((e.location?.length ?? 0) > 500 || (e.notes?.length ?? 0) > 5000) return "The place can have 500 characters, the notes 5,000.";
  return null;
}

/** One at a time per person: of two for the same time, the second finds it taken */
async function alone<T>(env: Env, userId: string, work: (inTime: () => void) => Promise<T>): Promise<T | Refusal> {
  for (let i = 0; i < 8; i++) {
    const done = await lockFor(env.DB, `calendar:${userId}`, LOCK_MS);
    const since = Date.now();
    if (done)
      return work(() => {
        if (Date.now() - since > LATEST_MS) throw new CalendarError("away", "The calendars answer too slowly just now. Nothing was changed: try again in a minute.");
      }).finally(done);
    await new Promise((r) => setTimeout(r, 400 + 300 * i));
  }
  return no("The calendar is busy with another change. Try again in a minute.", "away");
}

/** Is the time free, in everything that is on? null: yes */
async function taken(env: Env, rows: CalendarAccount[], start: number, end: number, but?: (p: Placed) => boolean): Promise<Refusal | null> {
  const g = await readGroup(env, rows, start, end);
  if (g.failed.length) return no(failedText(g.failed), g.failed.some((f) => f.again) ? "reconnect" : "away");
  return busyTimes(g.items.filter((x) => !but?.(x)), start, end).length ? no("That time is taken.", "busy") : null;
}

/** A new appointment. key: the same one again makes no second. overlap: also
 *  when the time is taken. again: when the first one of this key was moved
 *  since, it is a new wish; else the answer is that one, at its time now. */
export async function addAppointment(env: Env, userId: string, e: NewEvent, o: { key: string; overlap?: boolean; again?: boolean }): Promise<Booked | Refusal> {
  const wrong = eventError(e);
  if (wrong) return no(wrong);
  const keyOf = async (n: number) => (await sha256Hex(`calendar:${userId}:${o.key}${n ? `:${n}` : ""}`)).slice(0, 32);
  const key = await keyOf(0);
  return alone(env, userId, async (inTime) => {
    try {
      const rows = await accountsOf(env.DB, userId);
      const to = writeTarget(rows);
      if (!to) return no(rows.length ? "No calendar that is on can be written to." : "No calendar is connected.");
      const g = await readGroup(env, rows, e.start, e.end);
      const there = g.items.find((x) => x.key === key);
      if (there) return { where: { a: there.account, c: there.calendar, e: there.id }, calendarName: there.calendarName, start: there.start, end: there.end, already: true as const };
      if (!o.overlap) {
        if (g.failed.length) return no(failedText(g.failed), g.failed.some((f) => f.again) ? "reconnect" : "away");
        if (busyTimes(g.items, e.start, e.end).length) return no("That time is taken.", "busy");
      }
      for (let n = 0; n < 5; n++) {
        inTime();
        const k = await keyOf(n);
        const made = await using(env, to.row, async (api) => {
          const r = await api.add(to.calendar.id, k, e);
          return { id: r.id, was: r.there ? await api.event(to.calendar.id, r.id) : null };
        });
        const at = { where: { a: to.row.id, c: to.calendar.id, e: made.id }, calendarName: to.calendar.name };
        if (!made.was) return { ...at, start: e.start, end: e.end };
        const same = made.was.start === e.start && made.was.end === e.end;
        if (same || !o.again) return { ...at, start: made.was.start, end: made.was.end, already: true as const };
      }
      return no("The same appointment was added and moved a few times already. Give it another title.");
    } catch (err) {
      return asRefusal(err);
    }
  });
}

/** The appointment, if it is one we may change */
async function ours(env: Env, rows: CalendarAccount[], w: Where): Promise<{ row: CalendarAccount; name: string; is: Appointment } | Refusal> {
  const row = rows.find((r) => r.id === w.a);
  const cal = row?.calendars.find((c) => c.id === w.c);
  if (!row || !cal) return no("The calendar it was in isn't connected any more.", "gone");
  if (!cal.write) return no(`"${cal.name}" can't be changed from here.`);
  const is = await using(env, row, (api) => api.event(w.c, w.e));
  if (is.guests) return no("Others are invited to it: change it in the calendar itself, so they hear about it.");
  if (is.repeats && row.provider === "caldav") return no("It repeats: change it in the calendar itself.");
  return { row, name: cal.name, is };
}

export async function changeAppointment(env: Env, userId: string, w: Where, c: Partial<NewEvent>, o: { overlap?: boolean } = {}): Promise<Booked | Refusal> {
  return alone(env, userId, async (inTime) => {
    try {
      const rows = await accountsOf(env.DB, userId);
      const at = await ours(env, rows, w);
      if ("error" in at) return at;
      const start = c.start ?? at.is.start;
      // Only a new start: as long as it was
      const end = c.end ?? start + (at.is.end - at.is.start);
      const wrong = eventError({ ...c, start, end });
      if (wrong) return no(wrong);
      const moved = start !== at.is.start || end !== at.is.end;
      const busy = moved && !o.overlap ? await taken(env, rows, start, end, (x) => x.id === w.e && x.calendar === w.c) : null;
      if (busy) return busy;
      inTime();
      await using(env, at.row, (api) => api.change(w.c, w.e, moved ? { ...c, start, end } : { title: c.title, location: c.location, notes: c.notes }));
      return { where: w, calendarName: at.name, start, end };
    } catch (e) {
      return asRefusal(e);
    }
  });
}

export async function cancelAppointment(env: Env, userId: string, w: Where): Promise<{ cancelled: true; calendarName: string } | Refusal> {
  return alone(env, userId, async () => {
    try {
      const at = await ours(env, await accountsOf(env.DB, userId), w);
      if ("error" in at) return at;
      await using(env, at.row, (api) => api.remove(w.c, w.e));
      return { cancelled: true as const, calendarName: at.name };
    } catch (e) {
      // (it was gone already)
      return e instanceof CalendarError && e.kind === "gone" ? { cancelled: true as const, calendarName: "" } : asRefusal(e);
    }
  });
}
