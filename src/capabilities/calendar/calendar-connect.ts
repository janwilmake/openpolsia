// Connecting a calendar, and the switches of /account ("Calendars").
//
//   GET  /connect/calendar[?with=google|microsoft|apple|fastmail|other]
//        the kinds that are open, who sees what, and for a CalDAV one its
//        form. Anyone signed in, for their own account only: the address has
//        no token and gives nobody anything.
//   POST /connect/calendar   kind: on to Google's or Microsoft's sign-in with
//        a state (one_time "calendar-oauth": 10 minutes, one use, bound to the
//        person; PKCE S256), or the CalDAV name and app password, tried
//        before anything is kept
//   GET  /connect/calendar/<google|microsoft>/callback
//        the state taken by the same signed-in person, the code exchanged
//        with the exact redirect address, the calendars read, all stored
//   POST /api/account/calendars   (account-routes.ts) a switch, where new
//        appointments go, what a company gets, disconnect
//
// Writes are same-origin only (worker.ts isCrossSiteWrite). An app password
// is typed on our page only, never in a chat, and never put back in the page.
import type { Auth } from "../../platform/auth";
import { reserveDailyLimit } from "../../platform/caps";
import { b64url } from "../../platform/encode";
import { issueToken, oneTimeHash, takeToken } from "../../platform/one-time";
import { signInRedirect } from "../../platform/sign-in";
import { escapeHtml, type Env } from "../../platform/types";
import { readCapped } from "../../mcp/mcp-secret";
import { NETWORK_FORM_HEADERS, SECRET_PAGE_HEADERS, page, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { connectOrigin } from "../social/social-connect";
import { call, form, tokensOf } from "../social/social-http";
import { CALDAV_KNOWN, caldavLabel, caldavServer } from "./caldav";
import { CalendarError, type OneCalendar } from "./calendar-kinds";
import { calendarsIn, isLevel, setLevel } from "./calendar-share";
import { connectAccount, disconnectAccount, openKinds, sender, setCalendar, setZone, tryCaldav, type OAuthSecret } from "./calendars";
import { GOOGLE_SCOPES, GOOGLE_TOKEN, googleApi, googleAuthorize, googleKeys } from "./google";
import { validZone } from "./ical";
import { MICROSOFT_TOKEN, microsoftApi, microsoftAuthorize, microsoftKeys, microsoftMe } from "./microsoft";
import { CALENDARS_HOME, CALENDAR_CONNECT, calendarConnectedHTML, connectCalendarHTML, kindsOf, type Kind } from "./pages/calendars";

const STATE_MS = 10 * 60_000;
const TRIES_PER_DAY = 40;
const BODY_MAX = 4096;
type Provider = "google" | "microsoft";

const html = (body: string, status = 200, headers: Record<string, string> = NETWORK_FORM_HEADERS) => new Response(body, { status, headers });
const line = (title: string, text: string, status: number) => html(secretStateHTML(title, text, CALENDAR_CONNECT), status, SECRET_PAGE_HEADERS);
const go = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
const redirectOf = (origin: string, p: Provider) => `${origin}${CALENDAR_CONNECT}/${p}/callback`;
/** Where they are, for times without a zone */
const zoneHere = (request: Request): string => {
  const tz = (request as { cf?: { timezone?: unknown } }).cf?.timezone;
  return validZone(tz) ? tz : "UTC";
};

/** /connect/calendar...; null: not one of ours */
export async function handleCalendarConnect(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const back = url.pathname.match(/^\/connect\/calendar\/(google|microsoft)\/callback$/)?.[1] as Provider | undefined;
  if (!back && url.pathname !== CALENDAR_CONNECT) return null;
  const drop = () => request.body?.cancel().catch(() => {});
  const origin = connectOrigin(env, url);
  if (!origin || !["GET", "HEAD", "POST"].includes(request.method) || (back && request.method === "POST")) {
    drop();
    return line("Not here", "Open this page in your browser.", origin ? 405 : 404);
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    drop();
    // (a callback's code and state aren't carried through a sign-in)
    return back ? line("Signed out", "Sign in to Firmkit, then connect the calendar again.", 401) : signInRedirect(request, CALENDAR_CONNECT + (request.method === "POST" ? "" : url.search));
  }
  const user = session.user;
  const open = openKinds(env, user.id);
  const kinds = kindsOf(open);
  if (!kinds.length) {
    drop();
    return line("Not open yet", "Calendars can't be connected yet.", 404);
  }
  if (back) return callback(request, env, url, origin, user.id, back);
  if (request.method !== "POST") {
    const kind = kinds.find((k) => k === url.searchParams.get("with"));
    return html(connectCalendarHTML({ kinds, kind }));
  }

  const body = await readCapped(request, BODY_MAX);
  const f = new URLSearchParams("text" in body ? body.text : "");
  const kind = kinds.find((k) => k === f.get("kind"));
  if (!kind) return html(connectCalendarHTML({ kinds, error: "Pick one of these." }), 400);
  if (!(await reserveDailyLimit(env.DB, `calendar_connect:${user.id}`, TRIES_PER_DAY))) return line("Too many tries", "Try again tomorrow.", 429);
  if (kind === "google" || kind === "microsoft") {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const redirect = redirectOf(origin, kind);
    const state = await issueToken(env.DB, "calendar-oauth", { user: user.id, payload: { provider: kind, redirect, verifier } }, STATE_MS);
    return go(await (kind === "google" ? googleAuthorize : microsoftAuthorize)(env, redirect, state, verifier));
  }
  return appPassword(request, env, user.id, kinds, kind, f);
}

async function appPassword(request: Request, env: Env, userId: string, kinds: Kind[], kind: Exclude<Kind, Provider>, f: URLSearchParams): Promise<Response> {
  const name = (f.get("user") ?? "").trim();
  const password = (f.get("password") ?? "").trim();
  const server = kind === "other" ? f.get("server") ?? "" : CALDAV_KNOWN[kind].server;
  const again = (error: string) => html(connectCalendarHTML({ kinds, kind, user: name.slice(0, 200), server: server.slice(0, 500), error }), 400);
  if (!name || !password || name.length > 200 || password.length > 500 || /[\u0000-\u001f\u007f]/.test(name + password) || name.includes(":")) return again("Fill in both fields.");
  const at = caldavServer(server);
  if ("error" in at) return again(at.error);
  try {
    const { home, calendars, tz } = await tryCaldav(at, name, password, zoneHere(request));
    const label = `${caldavLabel(home)} (${name})`;
    return await connected(env, userId, label, await connectAccount(env, userId, { provider: "caldav", account: `${new URL(home).hostname.replace(/^p\d+-/, "")}:${name.toLowerCase()}`, label, home, tz, secret: { user: name, password }, calendars }), calendars);
  } catch (e) {
    if (!(e instanceof CalendarError)) throw e;
    return again(e.kind === "reconnect" ? "That name and app password aren't accepted. Use an app password, not your own password." : e.message);
  }
}

async function callback(request: Request, env: Env, url: URL, origin: string, userId: string, provider: Provider): Promise<Response> {
  const label = provider === "google" ? "Google" : "Microsoft";
  const state = url.searchParams.get("state") ?? "";
  const taken = state && state.length <= 200 ? await takeToken<{ provider: string; redirect: string; verifier: string }>(env.DB, "calendar-oauth", await oneTimeHash("calendar-oauth", state), { user: userId }) : null;
  const redirect = redirectOf(origin, provider);
  if (!taken || taken.payload.provider !== provider || taken.payload.redirect !== redirect) return line("Link expired", "Connect the calendar again.", 400);
  const keys = provider === "google" ? googleKeys(env) : microsoftKeys(env);
  const code = url.searchParams.get("code") ?? "";
  if (!code || !keys) return line("Not connected", provider === "microsoft" ? "Microsoft didn't allow it. With a work account, an admin there may have to allow Firmkit first." : "Google didn't allow it. Connect it again if you want to.", 400);
  const r = await call(provider === "google" ? GOOGLE_TOKEN : MICROSOFT_TOKEN, { method: "POST", ...form({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: keys.id, client_secret: keys.secret, code_verifier: taken.payload.verifier }) });
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (!t?.refresh) {
    console.error("calendar sign-in refused", provider, r.status, String(r.json?.error ?? "").slice(0, 60));
    return line("Not connected", `${label} didn't finish the sign-in. Try again.`, 502);
  }
  // (Google lets a person leave a box unticked)
  if (provider === "google" && !GOOGLE_SCOPES.every((s) => (r.json.scope as string | undefined)?.split(" ").includes(s))) return line("Not connected", "Google needs both boxes ticked: your list of calendars, and your appointments. Connect it again and tick them.", 400);
  const secret: OAuthSecret = { access: t.access, refresh: t.refresh, expiresAt: t.expiresAt ?? Date.now() + 3_000_000 };
  const send = sender(env, provider, secret, async () => {});
  try {
    let tz = zoneHere(request);
    let account: string;
    let who: string;
    let calendars: OneCalendar[];
    if (provider === "google") {
      const api = googleApi(send, tz);
      [tz, calendars] = await Promise.all([api.zone().then((z) => z ?? tz), api.calendars()]);
      // (the main calendar's id is the account's address)
      const main = calendars.find((c) => c.main);
      if (!main) return line("Not connected", "That Google account has no calendar.", 400);
      account = who = main.id;
    } else {
      const me = await microsoftMe(send);
      if (!me) return line("Not connected", "Microsoft gave no answer. Try again.", 502);
      [account, who] = [me.id, me.email];
      calendars = await microsoftApi(send, tz, who).calendars();
    }
    const name = `${label} (${who})`;
    return await connected(env, userId, name, await connectAccount(env, userId, { provider, account, label: name, tz, secret, calendars }), calendars);
  } catch (e) {
    if (!(e instanceof CalendarError)) throw e;
    return line("Not connected", provider === "microsoft" && e.kind === "gone" ? "That Microsoft account has no calendar." : e.message, 502);
  }
}

async function connected(env: Env, userId: string, label: string, r: Awaited<ReturnType<typeof connectAccount>>, calendars: OneCalendar[]): Promise<Response> {
  if ("error" in r) return line("Not connected", r.error, 400);
  const partly = (await calendarsIn(env.DB, { userId })).filter((c) => c.level !== "on").map((c) => c.companyName);
  const row = await env.DB.prepare(`SELECT calendars FROM calendar_account WHERE id = ?`).bind(r.id).first<{ calendars: string }>();
  const on = (row ? (JSON.parse(row.calendars) as OneCalendar[]) : calendars).filter((c) => c.on && !c.lost).map((c) => c.name);
  return html(calendarConnectedHTML({ label, again: r.again, on, total: calendars.length, partly }), 200, SECRET_PAGE_HEADERS);
}

/** A button of /account's "Calendars" (or a company page's question), for the signed-in person */
export async function changeAccountCalendars(env: Env, user: { id: string; email: string }, f: URLSearchParams): Promise<Response> {
  const wrong = (text: string, status = 400) => html(secretStateHTML("Not changed", text, CALENDARS_HOME), status, SECRET_PAGE_HEADERS);
  const what = f.get("do");
  if (what === "zone") return (await setZone(env, user.id, (f.get("zone") ?? "").trim())) ? go(CALENDARS_HOME) : wrong("That isn't a time zone we know: write it like Europe/Amsterdam.");
  if (what === "share") {
    const company = f.get("company");
    const level = f.get("level");
    if (!company || !isLevel(level)) return wrong("Say which company, and what it can do.");
    if (!(await setLevel(env, user, company === "all" ? null : company, level, "page")).length) return wrong("That company isn't yours, or no calendar is connected.");
    return go(f.get("from") === "company" ? `/dashboard/${encodeURIComponent(company)}` : CALENDARS_HOME);
  }
  const account = f.get("account") ?? "";
  if (what === "set") {
    const to = f.get("to");
    if (to !== "on" && to !== "off" && to !== "write") return wrong("Try again.");
    const r = await setCalendar(env, user.id, account, f.get("calendar") ?? "", to);
    return !r ? wrong("That calendar isn't there any more.") : "error" in r ? wrong(r.error) : go(CALENDARS_HOME);
  }
  if (what === "disconnect") {
    const r = await disconnectAccount(env, user.id, account);
    if (!r?.still) return go(CALENDARS_HOME);
    return html(page("Disconnected", `<h1>Disconnected</h1><p class="can">${escapeHtml(r.label)}: ${escapeHtml(r.still).replace(/https:\/\/\S+/, (u) => `<a href="${u}" rel="noopener noreferrer">${u}</a>`)}</p><p class="can"><a href="${CALENDARS_HOME}">Go back</a></p>`), 200, SECRET_PAGE_HEADERS);
  }
  return wrong("Try again.");
}
